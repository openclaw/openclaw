import fs from "node:fs/promises";
import path from "node:path";
import { resolveConfigDir } from "../infra/config-dir.js";
import { hasErrnoCode } from "../infra/errno.js";
import {
  INSTALL_ROLLBACK_DIR_PREFIX,
  INSTALL_STAGE_DIR_PREFIX,
} from "../infra/install-safe-path.js";
import {
  resolveDefaultPluginExtensionsDir,
  resolveDefaultPluginGitDir,
  resolvePluginNpmProjectsDir,
} from "./install-paths.js";

const ABANDONED_INSTALL_MIN_AGE_MS = 24 * 60 * 60 * 1_000;
const INSTALL_BACKUPS_DIR_NAME = ".openclaw-install-backups";

export type ListAbandonedPluginInstallsOptions = {
  onError?: (error: unknown, directory: string) => void;
};

async function listChildDirs(
  directory: string,
  onError?: (error: unknown, directory: string) => void,
): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      onError?.(error, directory);
    }
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(directory, entry.name));
}

function isAbandonedInstallDirName(name: string): boolean {
  return name.startsWith(INSTALL_STAGE_DIR_PREFIX) || name.startsWith(INSTALL_ROLLBACK_DIR_PREFIX);
}

export async function listAbandonedPluginInstalls(
  options?: ListAbandonedPluginInstallsOptions,
): Promise<string[]> {
  const onError = options?.onError;
  const extensionsDir = resolveDefaultPluginExtensionsDir();
  const [extensionChildren, gitChildren, npmChildren, hookChildren] = await Promise.all([
    listChildDirs(extensionsDir, onError),
    listChildDirs(resolveDefaultPluginGitDir(), onError).then((repos) =>
      Promise.all(repos.map((repo) => listChildDirs(repo, onError))).then((lists) => lists.flat()),
    ),
    listChildDirs(resolvePluginNpmProjectsDir(), onError),
    listChildDirs(path.join(resolveConfigDir(), "hooks"), onError),
  ]);
  const extensionPluginDirs = extensionChildren.filter((directory) => {
    const name = path.basename(directory);
    return !isAbandonedInstallDirName(name) && name !== INSTALL_BACKUPS_DIR_NAME;
  });
  const nestedExtensionRollbacks = (
    await Promise.all(
      extensionPluginDirs.map((pluginDir) =>
        listChildDirs(pluginDir, onError).then((dirs) =>
          dirs.filter((dir) => path.basename(dir).startsWith(INSTALL_ROLLBACK_DIR_PREFIX)),
        ),
      ),
    )
  ).flat();

  const candidates = [
    ...[...extensionChildren, ...gitChildren, ...npmChildren, ...hookChildren].filter((dir) =>
      isAbandonedInstallDirName(path.basename(dir)),
    ),
    ...nestedExtensionRollbacks,
  ];
  const cutoff = Date.now() - ABANDONED_INSTALL_MIN_AGE_MS;
  const abandoned: string[] = [];
  for (const directory of candidates) {
    let stat;
    try {
      stat = await fs.lstat(directory);
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        onError?.(error, directory);
      }
      continue;
    }
    if (stat.isDirectory() && stat.mtimeMs < cutoff) {
      abandoned.push(directory);
    }
  }
  return abandoned;
}
