import fsSync, { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DirectoryMode } from "@openclaw/fs-safe/atomic";

const OPEN_DIR_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY;

export function stateRootDirectoryMode(
  directory: string,
  stateDir: string,
): DirectoryMode | undefined {
  return path.resolve(directory) === path.resolve(stateDir) ? "preserve" : undefined;
}

export function readExistingStateRootMode(
  directory: string,
  stateDir: string,
  ioFs: typeof fsSync = fsSync,
): number | undefined {
  if (stateRootDirectoryMode(directory, stateDir) === undefined) {
    return undefined;
  }
  const stat = ioFs.lstatSync(directory, { throwIfNoEntry: false });
  return stat?.isDirectory() ? stat.mode & 0o7777 : undefined;
}

export async function tightenPrivateDirChain(
  rootDir: string,
  targetDir: string,
  mode: number,
): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  const root = path.resolve(rootDir);
  const parent = path.resolve(targetDir);
  const relative = path.relative(root, parent);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return;
  }
  const chain: string[] = [root];
  if (relative) {
    let current = root;
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment);
      chain.push(current);
    }
  }
  for (const dir of chain) {
    let handle;
    try {
      handle = await fs.open(dir, OPEN_DIR_FLAGS);
    } catch {
      return;
    }
    try {
      const stat = await handle.stat();
      if ((stat.mode & 0o777) !== mode) {
        await handle.chmod(mode);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}

export function tightenPrivateDirRootSync(rootDir: string, mode: number): void {
  if (process.platform === "win32") {
    return;
  }
  let fd: number | undefined;
  try {
    fd = fsSync.openSync(rootDir, OPEN_DIR_FLAGS);
    const stat = fsSync.fstatSync(fd);
    if ((stat.mode & 0o777) !== mode) {
      fsSync.fchmodSync(fd, mode);
    }
  } catch {
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {}
    }
  }
}
