import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  type Dirent,
  type Stats,
} from "node:fs";
import path from "node:path";
import { isManagedGitHubProfileId } from "../config/github-identity-profile-id.js";
import { resolveStateDir } from "../config/state-dir.js";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import {
  applyBestEffortPrivateStateMode,
  warnSkippedStatePermissionRestore,
} from "./private-state-mode.js";

/** Private stores this installation owns beside its shared state database. */
const PRIVATE_STATE_STORES = Object.freeze([
  // Keep in step with resolveClientCredentialStorePath and
  // resolveDaemonRuntimePinStorePath; openclaw-state-db-permissions.test.ts asserts it.
  ["client", "credentials.sqlite"],
  ["control", "services.sqlite"],
] as const);

/** Mirrors resolveUpdateCaptureRoot, which is a hard sibling of the state directory. */
const UPDATE_CAPTURE_ROOT_SUFFIX = ".update-captures";

/** Mirrors resolveManagedGitHubAgentKey, which hashes an agent id into this name. */
const MANAGED_GITHUB_AGENT_KEY_PATTERN = /^[a-f0-9]{64}$/u;

/** Opens an enumerated store path, refusing a symlink standing in for it. */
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
    // O_NOFOLLOW reports a symlinked final component as ELOOP, or EMLINK on some BSDs.
    if (hasErrnoCode(error, "ELOOP") || hasErrnoCode(error, "EMLINK")) {
      warnSkippedStatePermissionRestore(target, "symbolic link");
      return undefined;
    }
    // Admission needs to read the object, which a foreign owner or a mode
    // without owner-read refuses. Permission hardening stays best-effort and
    // must not take the gateway down; the store's own owner still
    // decides whether this process may use it.
    if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
      warnSkippedStatePermissionRestore(target, String(error), true);
      return undefined;
    }
    throw error;
  }
}

/** True while the descriptor and the pathname still name one filesystem object. */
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

/**
 * Restores one admitted, installation-owned object through its descriptor.
 *
 * Deliberately narrow, so this stays a repair rather than a policy change:
 * foreign-owned objects are left alone, an already-private object is untouched
 * so its ctime stays stable, an object carrying world permission bits is left
 * for its owner to refuse because fsGroup never sets those, and a file with
 * more than one link is refused because its other name may sit outside this
 * installation, where this repair has no authority.
 *
 * Returns true when the object is admitted as this installation's own, so the
 * caller may go on to inspect what it contains.
 */
function restoreAdmittedModeSync(fd: number, target: string, kind: "directory" | "file"): boolean {
  const opened = fstatSync(fd, { bigint: true });
  if (kind === "directory" ? !opened.isDirectory() : !opened.isFile()) {
    warnSkippedStatePermissionRestore(target, `not a regular ${kind}`);
    return false;
  }
  if (!describesSamePathSync(fd, target)) {
    return false;
  }
  if (kind === "file" && opened.nlink !== 1n) {
    warnSkippedStatePermissionRestore(target, "more than one link");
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
  applyBestEffortPrivateStateMode(target, Number(bits & 0o700n), fd);
  return true;
}

/** Restore only named files while their admitted directory still occupies this path. */
function restoreStoreSync(directory: string, files: readonly string[]): void {
  const directoryFd = openStorePathSync(directory, true);
  if (directoryFd === undefined) {
    return;
  }
  try {
    if (!restoreAdmittedModeSync(directoryFd, directory, "directory")) {
      return;
    }
    for (const file of files) {
      if (!describesSamePathSync(directoryFd, directory)) {
        return;
      }
      const target = path.join(directory, file);
      const fd = openStorePathSync(target, false);
      if (fd === undefined) {
        continue;
      }
      try {
        restoreAdmittedModeSync(fd, target, "file");
      } finally {
        closeSync(fd);
      }
    }
  } finally {
    closeSync(directoryFd);
  }
}

/** Entries of a directory this repair may read, or none when it is absent or unreadable. */
function readDirectorySync(directory: string): Dirent[] {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
      return [];
    }
    // Reading a store this process cannot enter leaves it exactly as found;
    // permission hardening stays best-effort and must not take the gateway
    // down. Unexpected failures still throw so hardening stays loud.
    if (!hasErrnoCode(error, "EACCES") && !hasErrnoCode(error, "EPERM")) {
      throw error;
    }
    warnSkippedStatePermissionRestore(directory, String(error), true);
    return [];
  }
}

/**
 * Directory names under a container that a store owner minted and still accepts.
 *
 * The container is not private itself: a remount widens it with the rest of the
 * volume and nothing reads its mode. It only has to still be the directory this
 * path names, so a symlinked scope ends the search instead of lending the
 * repair to another tree.
 */
function listMintedStoreDirectoriesSync(
  container: string,
  accepts: (name: string) => boolean,
): string[] {
  const containerFd = openStorePathSync(container, true);
  if (containerFd === undefined) {
    return [];
  }
  try {
    if (!describesSamePathSync(containerFd, container)) {
      return [];
    }
    return readDirectorySync(container)
      .filter((entry) => entry.isDirectory() && accepts(entry.name))
      .map((entry) => entry.name);
  } finally {
    closeSync(containerFd);
  }
}

/**
 * True while every component of `relativeDirectory` below `base` names itself.
 *
 * Descriptor admission refuses a symlink at the component it opens, not at the
 * components above it: a symlinked `credentials` or `credentials/github` would
 * resolve a store below it to a tree outside this installation, and the
 * descriptor/name comparison cannot tell, because lstat follows the same
 * components. Nothing below such a component belongs to this installation, so
 * the search stops there and leaves those modes for their owner.
 */
function namesPlainDirectoryChainSync(base: string, relativeDirectory: string): boolean {
  let current = base;
  for (const part of relativeDirectory.split(path.sep)) {
    current = path.join(current, part);
    let entry: Stats;
    try {
      entry = lstatSync(current);
    } catch (error) {
      // An absent or unreadable component leaves nothing of ours below it.
      if (
        hasErrnoCode(error, "ENOENT") ||
        hasErrnoCode(error, "ENOTDIR") ||
        hasErrnoCode(error, "EACCES") ||
        hasErrnoCode(error, "EPERM")
      ) {
        return false;
      }
      throw error;
    }
    if (!entry.isDirectory()) {
      return false;
    }
  }
  return true;
}

/**
 * Restores the managed GitHub identity generations this installation minted.
 */
function restoreMintedGitHubStoresSync(stateDir: string): void {
  if (!namesPlainDirectoryChainSync(stateDir, path.join("credentials", "github"))) {
    return;
  }
  const managedGitHub = path.join(stateDir, "credentials", "github");
  const scopeDirectories = ["system", "personal"].map((scope) => path.join(managedGitHub, scope));
  // Agent-scoped identities keep their generations one level below a hashed key.
  for (const agentKey of listMintedStoreDirectoriesSync(
    path.join(managedGitHub, "agents"),
    (name) => MANAGED_GITHUB_AGENT_KEY_PATTERN.test(name),
  )) {
    scopeDirectories.push(path.join(managedGitHub, "agents", agentKey));
  }
  for (const scopeDirectory of scopeDirectories) {
    for (const profileId of listMintedStoreDirectoriesSync(
      scopeDirectory,
      isManagedGitHubProfileId,
    )) {
      restoreStoreSync(path.join(scopeDirectory, profileId), ["config.yml", "hosts.yml"]);
    }
  }
}

/** Node startup reads the version during plugin registration, before command preparation. */
export function restoreCodexRuntimeFileModes(stateDir: string): void {
  if (process.platform !== "win32") {
    restoreStoreSync(path.join(stateDir, "codex-runtime"), ["version", "config.toml"]);
  }
}

/**
 * Restores private modes that an fsGroup volume remount broadens.
 *
 * Kubernetes re-applies `fsGroup` group permissions to every directory and file
 * of a volume on each mount, and Linux propagates the volume's setgid bit into
 * directories the gateway creates under it. The private-storage owners then
 * refuse to open state this installation already owns, and the Gateway cannot
 * start. `fsGroupChangePolicy: OnRootMismatch` only narrows when this
 * will happen; it does not restore permissions already broadened.
 *
 * This repairs an enumerated set of owned paths before those owners run, so
 * every downstream admission check stays exactly as strict as before.
 */
export function restorePrivateStateStoreModes(env: NodeJS.ProcessEnv): void {
  if (process.platform === "win32") {
    return;
  }
  // Each store admits itself through its own descriptor, so a state directory
  // that holds only some of them — a capture-only volume, or stores whose
  // databases live under a custom path — is still repaired for what it holds.
  // No installation-wide pre-check: one would skip a valid store whenever an
  // unrelated one is absent.
  // The state root itself is deliberately left alone: a shared, group-accessible
  // state root is a supported layout, and config publication preserves its mode
  // (src/config/io.write-config.test.ts). Only the private stores under and
  // beside it must be private.
  const stateDir = path.resolve(resolveStateDir(env));
  restoreStoreSync(`${stateDir}${UPDATE_CAPTURE_ROOT_SUFFIX}`, []);
  for (const [directory, file] of PRIVATE_STATE_STORES) {
    restoreStoreSync(path.join(stateDir, directory), resolveSqliteDatabaseFilePaths(file));
  }
  restoreMintedGitHubStoresSync(stateDir);
  restoreCodexRuntimeFileModes(stateDir);
}
