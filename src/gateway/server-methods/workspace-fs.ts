import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createAsyncLock, readFileWindowFully } from "@openclaw/fs-safe/advanced";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import type {
  SessionFileBrowserEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import { readRootFileInWorker } from "../../agents/sessions/tools/read-file.js";
import {
  getAgentWorkspaceAccess,
  type AgentWorkspaceAccess,
} from "../../agents/workspace-access.js";
import { root as fsSafeRoot, FsSafeError } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { isSqliteFilePath } from "../../infra/sqlite-file-path.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";

type LocalWorkspaceRoot = Awaited<ReturnType<typeof fsSafeRoot>>;
export type WorkspaceRoot =
  | LocalWorkspaceRoot
  | {
      rootReal: string;
      access: AgentWorkspaceAccess;
    };
type WorkspacePathStat = Pick<
  Awaited<ReturnType<LocalWorkspaceRoot["stat"]>>,
  "isFile" | "isDirectory" | "size" | "mtimeMs"
>;
export type WorkspaceDirEntry = WorkspacePathStat & { name: string };
type WorkspaceFileReadResult = {
  buffer: Buffer;
  stat: { size: number; mtimeMs: number; mode?: number };
  canonicalPath: string;
  readOnly?: boolean;
};

export const enqueueWorkspaceFileUpdate = createAsyncLock();

export async function openWorkspaceRoot(rootDir: string): Promise<WorkspaceRoot | undefined> {
  const access = getAgentWorkspaceAccess(rootDir);
  if (access) {
    return { rootReal: path.resolve(rootDir), access };
  }
  try {
    return await fsSafeRoot(rootDir, {
      hardlinks: "reject",
      maxBytes: WORKSPACE_PREVIEW_MAX_BYTES,
      symlinks: "reject",
    });
  } catch {
    return undefined;
  }
}

async function requiresIsolatedRead(root: LocalWorkspaceRoot, filePath: string): Promise<boolean> {
  return isSqliteFilePath(filePath) || (await root.stat(filePath)).nlink > 1;
}

async function readLocalWorkspaceFile(
  root: LocalWorkspaceRoot,
  filePath: string,
  maxBytes = root.defaults.maxBytes,
) {
  return (await requiresIsolatedRead(root, filePath))
    ? await readRootFileInWorker({
        rootDir: root.rootReal,
        path: filePath,
        hardlinks: root.defaults.hardlinks ?? "reject",
        maxBytes,
      })
    : await root.read(filePath, { maxBytes });
}

export async function readLocalWorkspaceFileWindow(
  root: LocalWorkspaceRoot,
  filePath: string,
  window: { position: number; length: number },
  assertCurrent?: () => void,
) {
  if (await requiresIsolatedRead(root, filePath)) {
    assertCurrent?.();
    return await readRootFileInWorker({
      rootDir: root.rootReal,
      path: filePath,
      hardlinks: root.defaults.hardlinks ?? "reject",
      window,
    });
  }
  const opened = await root.open(filePath);
  await using handle = opened.handle;
  assertCurrent?.();
  const buffer = Buffer.alloc(
    Math.min(window.length, Math.max(0, opened.stat.size - window.position)),
  );
  const bytesRead = await readFileWindowFully(handle, buffer, window.position);
  return { buffer: buffer.subarray(0, bytesRead), realPath: opened.realPath, stat: opened.stat };
}

function remoteFilePath(root: WorkspaceRoot, browserPath: string): string {
  const resolved = resolveWorkspacePath(root.rootReal, browserPath || ".");
  if (!resolved) {
    throw new Error("Path escapes the workspace");
  }
  return resolved;
}

export async function statWorkspacePath(
  rootDir: string | WorkspaceRoot,
  browserPath: string,
  assertCurrent?: () => void,
): Promise<WorkspacePathStat | undefined> {
  const workspaceRoot = typeof rootDir === "string" ? await openWorkspaceRoot(rootDir) : rootDir;
  if (!workspaceRoot) {
    return undefined;
  }
  assertCurrent?.();
  if ("access" in workspaceRoot) {
    const stat = await workspaceRoot.access.bridge.stat({
      filePath: remoteFilePath(workspaceRoot, browserPath),
    });
    return stat
      ? {
          isFile: stat.type === "file",
          isDirectory: stat.type === "directory",
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        }
      : undefined;
  }
  try {
    return await workspaceRoot.stat(literalHomeRelativePath(browserPath) || ".");
  } catch {
    return undefined;
  }
}

export async function listWorkspacePath(
  rootDir: string | WorkspaceRoot,
  browserPath: string,
  assertCurrent?: () => void,
): Promise<WorkspaceDirEntry[] | undefined> {
  const workspaceRoot = typeof rootDir === "string" ? await openWorkspaceRoot(rootDir) : rootDir;
  if (!workspaceRoot) {
    return undefined;
  }
  assertCurrent?.();
  if ("access" in workspaceRoot) {
    const list = workspaceRoot.access.bridge.readDirectory;
    if (!list) {
      throw new Error("Workspace host does not support directory browsing");
    }
    const filePath = remoteFilePath(workspaceRoot, browserPath);
    const entries = await list({ filePath });
    const result: WorkspaceDirEntry[] = [];
    for (const entry of entries) {
      let stat: WorkspacePathStat | undefined;
      if (entry.isFile !== undefined && entry.size !== undefined && entry.mtimeMs !== undefined) {
        stat = {
          isFile: entry.isFile,
          isDirectory: entry.isDirectory,
          size: entry.size,
          mtimeMs: entry.mtimeMs,
        };
      } else {
        try {
          stat = await statWorkspacePath(
            workspaceRoot,
            path.join(browserPath, entry.name),
            assertCurrent,
          );
        } catch (error) {
          const code = extractErrorCode(error);
          if (code === "SYMLINK_REDIRECT" || code === "UNSUPPORTED_FILE_TYPE") {
            continue;
          }
          throw error;
        }
      }
      if (stat) {
        result.push({ ...stat, name: entry.name });
      }
    }
    return result;
  }
  try {
    return await workspaceRoot.list(literalHomeRelativePath(browserPath) || ".", {
      withFileTypes: true,
    });
  } catch (error) {
    if (error instanceof FsSafeError && error.code === "invalid-path") {
      throw new FsSafeError(
        "invalid-path",
        `Cannot list workspace directory ${JSON.stringify(browserPath || ".")}: ${error.message}`,
        { cause: error },
      );
    }
    return undefined;
  }
}

export async function readWorkspaceFile(
  rootDir: string | WorkspaceRoot,
  browserPath: string,
  opts?: { maxBytes?: number; assertCurrent?: () => void },
): Promise<WorkspaceFileReadResult | undefined | "too-large"> {
  const workspaceRoot = typeof rootDir === "string" ? await openWorkspaceRoot(rootDir) : rootDir;
  if (!workspaceRoot) {
    return undefined;
  }
  opts?.assertCurrent?.();
  if ("access" in workspaceRoot) {
    const filePath = remoteFilePath(workspaceRoot, browserPath);
    const stat = await workspaceRoot.access.bridge.stat({ filePath });
    if (!stat || stat.type !== "file") {
      return undefined;
    }
    const maxBytes = opts?.maxBytes ?? WORKSPACE_PREVIEW_MAX_BYTES;
    if (stat.size > maxBytes) {
      return "too-large";
    }
    opts?.assertCurrent?.();
    let buffer: Buffer;
    try {
      buffer = await workspaceRoot.access.bridge.readFile({ filePath, maxBytes });
    } catch (error) {
      if (extractErrorCode(error) === "FILE_TOO_LARGE") {
        return "too-large";
      }
      throw error;
    }
    if (buffer.length > maxBytes) {
      return "too-large";
    }
    return {
      buffer,
      stat: { size: buffer.length, mtimeMs: stat.mtimeMs },
      canonicalPath: workspaceRelativePath(workspaceRoot.rootReal, filePath),
      readOnly: true,
    };
  }
  try {
    const read = await readLocalWorkspaceFile(
      workspaceRoot,
      literalHomeRelativePath(browserPath),
      opts?.maxBytes,
    );
    return {
      ...read,
      canonicalPath: workspaceRelativePath(workspaceRoot.rootReal, read.realPath),
    };
  } catch (err) {
    if (extractErrorCode(err) === "too-large") {
      return "too-large";
    }
    return undefined;
  }
}

export async function readWorkspaceFilePrefix(
  rootDir: string | WorkspaceRoot,
  browserPath: string,
  maxBytes: number,
): Promise<WorkspaceFileReadResult | undefined | "unsupported"> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    return undefined;
  }
  const workspaceRoot = typeof rootDir === "string" ? await openWorkspaceRoot(rootDir) : rootDir;
  if (!workspaceRoot) {
    return undefined;
  }
  if ("access" in workspaceRoot) {
    return "unsupported";
  }
  try {
    const { buffer, realPath, stat } = await readLocalWorkspaceFileWindow(
      workspaceRoot,
      literalHomeRelativePath(browserPath),
      { position: 0, length: maxBytes },
    );
    return {
      buffer,
      canonicalPath: workspaceRelativePath(workspaceRoot.rootReal, realPath),
      stat,
    };
  } catch {
    return undefined;
  }
}

export type WorkspaceFileUpdateResult =
  | { status: "updated"; canonicalPath: string; hash: string; stat: WorkspacePathStat }
  | { status: "conflict"; currentHash: string }
  | { status: "unsafe" };

export async function updateWorkspaceFile(
  rootDir: string,
  browserPath: string,
  content: string | Buffer,
  expectedHash: string | undefined,
  assertCurrent?: () => void,
  options?: { maxBytes?: number },
): Promise<WorkspaceFileUpdateResult> {
  const workspaceRoot = await openWorkspaceRoot(rootDir);
  if (!workspaceRoot) {
    return { status: "unsafe" };
  }
  if ("access" in workspaceRoot) {
    throw new Error("This workspace host supports file previews but not conflict-safe editing");
  }
  return await enqueueWorkspaceFileUpdate<WorkspaceFileUpdateResult>(async () => {
    let current: Awaited<ReturnType<typeof readLocalWorkspaceFile>>;
    try {
      current = await readLocalWorkspaceFile(
        workspaceRoot,
        literalHomeRelativePath(browserPath),
        options?.maxBytes,
      );
    } catch {
      return { status: "unsafe" };
    }
    if (typeof content === "string" && decodeUtf8Strict(current.buffer) === undefined) {
      return { status: "unsafe" };
    }
    const currentHash = sha256Hex(current.buffer);
    if (expectedHash !== undefined && currentHash !== expectedHash) {
      return { status: "conflict", currentHash };
    }
    assertCurrent?.();
    await workspaceRoot.write(literalHomeRelativePath(browserPath), content, {
      ...(typeof content === "string" ? { encoding: "utf8" as const } : {}),
      renameIdentity: "strict",
      assertBeforeMutation: assertCurrent,
    });
    const stat = await workspaceRoot.stat(literalHomeRelativePath(browserPath));
    if (!stat.isFile) {
      return { status: "unsafe" };
    }
    return {
      status: "updated",
      canonicalPath: workspaceRelativePath(workspaceRoot.rootReal, current.realPath),
      hash: sha256Hex(content),
      stat,
    };
  });
}

export async function createWorkspaceUploadBatch(params: {
  rootDir: string;
  files: ReadonlyArray<{ relativePath: string; data: Buffer }>;
  assertCurrent: () => void;
}): Promise<{ rootDir: string; paths: string[] }> {
  if (
    !params.files.length ||
    params.files.length > 64 ||
    params.files.reduce((sum, file) => sum + file.data.length, 0) > 5 * 1024 * 1024
  ) {
    throw new Error("Workspace upload exceeds the batch limit");
  }
  const names = new Set<string>();
  for (const file of params.files) {
    const segments = file.relativePath.split("/");
    if (
      file.relativePath.length > 2048 ||
      file.relativePath.includes("\\") ||
      segments.some(
        (segment) =>
          !segment ||
          segment === "." ||
          segment === ".." ||
          segment.includes(":") ||
          containsAsciiControlCharacter(segment),
      ) ||
      names.has(file.relativePath)
    ) {
      throw new Error("Invalid workspace upload path");
    }
    names.add(file.relativePath);
  }
  params.assertCurrent();
  const root = await openWorkspaceRoot(params.rootDir);
  params.assertCurrent();
  if (!root || "access" in root) {
    throw new Error("This workspace does not provide local upload publication authority");
  }
  const directory = ".openclaw/uploads/mcp-form-" + randomUUID();
  const paths: string[] = [];
  for (const file of params.files) {
    const relativePath = directory + "/" + file.relativePath;
    params.assertCurrent();
    await root.write(relativePath, file.data, {
      mkdir: true,
      overwrite: false,
      mode: 0o600,
      assertBeforeMutation: params.assertCurrent,
    });
    paths.push(path.join(root.rootReal, relativePath));
  }
  return { rootDir: path.join(root.rootReal, directory), paths };
}

export function isWorkspaceTextBuffer(buffer: Buffer): boolean {
  return !buffer.includes(0) && isUtf8(buffer);
}

export function decodeUtf8Strict(buffer: Buffer): string | undefined {
  if (buffer.includes(0)) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return undefined;
  }
}

export function workspaceRelativePath(root: string, resolved: string): string {
  return path.relative(root, resolved).split(path.sep).join("/");
}

export function normalizeRelativePath(value: string | undefined): string {
  if (!value) {
    return "";
  }
  return value
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part && part !== ".")
    .join("/");
}

export function normalizeWorkspaceRelativePath(value: string | undefined): string {
  if (!value) {
    return "";
  }
  return (path.sep === "\\" ? value.replaceAll("\\", "/") : value)
    .split("/")
    .filter((part) => part && part !== ".")
    .join("/");
}

export function literalHomeRelativePath(value: string): string {
  return /^~(?:$|[\\/])/.test(value) ? `./${value}` : value;
}

export function literalWorkspaceRelativePath(value: string): string {
  return value.startsWith("@") ? `./${value}` : literalHomeRelativePath(value);
}

export function resolveWorkspacePath(
  root: string | undefined,
  filePath: string,
): string | undefined {
  if (!root) {
    return undefined;
  }
  const resolved = path.resolve(root, filePath);
  return isPathInside(root, resolved) ? resolved : undefined;
}

export function toUpdatedAtMs(mtimeMs: number): number {
  return Math.floor(mtimeMs);
}

export function toWorkspaceBrowserEntry(
  browserPath: string,
  dirent: WorkspaceDirEntry,
  relevance?: ReadonlyMap<string, SessionFileRelevance>,
): SessionFileBrowserEntry | undefined {
  const kind = dirent.isFile ? "file" : dirent.isDirectory ? "directory" : undefined;
  if (!kind) {
    return undefined;
  }
  let sessionKind = kind === "file" ? relevance?.get(browserPath) : undefined;
  if (kind === "directory" && relevance) {
    const prefix = browserPath ? `${browserPath}/` : "";
    for (const [filePath, fileKind] of relevance) {
      if (filePath.startsWith(prefix) && filePath !== browserPath) {
        sessionKind = !sessionKind || sessionKind === fileKind ? fileKind : "mixed";
      }
    }
  }
  return {
    path: literalWorkspaceRelativePath(browserPath),
    name: dirent.name,
    kind,
    ...(kind === "file" ? { size: dirent.size } : {}),
    updatedAtMs: toUpdatedAtMs(dirent.mtimeMs),
    ...(sessionKind ? { sessionKind } : {}),
  };
}

export function sortDirents<T extends { name: string }>(dirents: readonly T[]): T[] {
  return dirents.toSorted((a, b) => a.name.localeCompare(b.name));
}

export function sortWorkspaceEntries<T extends { kind: "file" | "directory"; name: string }>(
  entries: readonly T[],
): T[] {
  return entries.toSorted((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "directory" ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });
}
