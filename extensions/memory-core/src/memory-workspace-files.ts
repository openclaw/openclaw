import type { Dirent, Stats } from "node:fs";
import fs from "node:fs/promises";
import type { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import {
  getAgentWorkspaceAccess,
  WorkspaceAccessUnavailableError,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { isPathInside } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  listMemoryFiles,
  normalizeExtraMemoryPathEntries,
  type MemoryWorkspaceFiles,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";

type MemoryWorkspaceMaintenance = NonNullable<MemoryWorkspaceFiles["maintenance"]>;

export function getMemoryWorkspaceMaintenance(
  workspaceDir: string,
): MemoryWorkspaceMaintenance | undefined {
  const access = getAgentWorkspaceAccess(workspaceDir, "memoryFiles");
  if (!access?.memoryFiles) {
    return undefined;
  }
  const files = access.memoryFiles.maintenance;
  if (!files) {
    throw new WorkspaceAccessUnavailableError("Remote Memory maintenance is unavailable");
  }
  return files;
}

async function readWorkspaceFile(workspaceDir: string, filePath: string): Promise<Buffer> {
  const files = getMemoryWorkspaceMaintenance(workspaceDir);
  return files ? await files.readFile(filePath) : await fs.readFile(filePath);
}

export async function readWorkspaceText(workspaceDir: string, filePath: string): Promise<string> {
  return decodeUtf8Input(
    await readWorkspaceFile(workspaceDir, filePath),
    `Memory file ${filePath} (preserve the original and convert a copy to UTF-8 before retrying)`,
  );
}

type FileInfo = Pick<
  Stats,
  "size" | "mtimeMs" | "mode" | "isFile" | "isDirectory" | "isSymbolicLink"
>;

export async function inspectWorkspaceFile(
  workspaceDir: string,
  filePath: string,
  followSymlinks = true,
): Promise<FileInfo> {
  const files = getMemoryWorkspaceMaintenance(workspaceDir);
  if (!files) {
    return followSymlinks ? await fs.stat(filePath) : await fs.lstat(filePath);
  }
  const info = await files.stat(filePath, followSymlinks);
  return {
    ...info,
    isFile: () => info.isFile,
    isDirectory: () => info.isDirectory,
    isSymbolicLink: () => info.isSymbolicLink,
  };
}

export async function listWorkspaceDirectory(
  workspaceDir: string,
  directory: string,
): Promise<Array<Pick<Dirent, "name" | "isFile" | "isDirectory" | "isSymbolicLink">>> {
  const files = getMemoryWorkspaceMaintenance(workspaceDir);
  if (!files) {
    return await fs.readdir(directory, { withFileTypes: true });
  }
  return (await files.listDirectory(directory)).map((entry) => ({
    name: entry.name,
    isFile: () => entry.isFile,
    isDirectory: () => entry.isDirectory,
    isSymbolicLink: () => entry.isSymbolicLink,
  }));
}

export const listWorkspaceMemoryFiles: typeof listMemoryFiles = async (workspaceDir, ...args) => {
  const access = getAgentWorkspaceAccess(workspaceDir, "memoryFiles");
  if (!access?.memoryFiles) {
    return await listMemoryFiles(workspaceDir, ...args);
  }
  return await access.memoryFiles.listFiles(workspaceDir, ...args);
};

export function importCanReadExtraFolders(
  config: OpenClawConfig,
  agent: ReturnType<typeof resolveAgentConfig>,
  workspaceDir: string,
  extraPaths: Parameters<typeof listMemoryFiles>[1],
): boolean {
  const defaults = config.agents?.defaults?.sandbox;
  const readable = [workspaceDir];
  if ((agent?.tools?.fs?.workspaceOnly ?? config.tools?.fs?.workspaceOnly) !== true) {
    if ((agent?.sandbox?.mode ?? defaults?.mode) !== "all") {
      return true;
    }
    for (const bind of [
      ...(defaults?.docker?.binds ?? []),
      ...(agent?.sandbox?.docker?.binds ?? []),
    ]) {
      readable.push(bind.split(":", 1)[0]!);
    }
  }
  return normalizeExtraMemoryPathEntries(workspaceDir, extraPaths).every((entry) =>
    readable.some((root) => isPathInside(root, entry.path)),
  );
}
