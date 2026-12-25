import fs from "node:fs/promises";
import path from "node:path";
import { resolveConfigDir } from "../infra/config-dir.js";
import { ignoreMissingPath } from "../infra/errno.js";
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

async function listChildDirs(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(ignoreMissingPath);
  return (entries ?? [])
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(directory, entry.name));
}

export async function listAbandonedPluginInstalls(): Promise<string[]> {
  const installBases = [
    resolveDefaultPluginExtensionsDir(),
    resolvePluginNpmProjectsDir(),
    path.join(resolveConfigDir(), "hooks"),
    ...(await listChildDirs(resolveDefaultPluginGitDir())),
  ];
  const cutoff = Date.now() - ABANDONED_INSTALL_MIN_AGE_MS;
  const abandoned: string[] = [];
  for (const directory of (await Promise.all(installBases.map(listChildDirs))).flat()) {
    const name = path.basename(directory);
    if (
      !name.startsWith(INSTALL_STAGE_DIR_PREFIX) &&
      !name.startsWith(INSTALL_ROLLBACK_DIR_PREFIX)
    ) {
      continue;
    }
    const stat = await fs.lstat(directory).catch(ignoreMissingPath);
    if (stat && stat.mtimeMs < cutoff) {
      abandoned.push(directory);
    }
  }
  return abandoned;
}
