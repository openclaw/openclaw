// Local access uses fs-safe roots; remote access stays with the registered
// workspace provider and its path/byte/lifecycle checks.
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  assertDirectoryIdentitySync,
  createAsyncLock,
  readDirectoryIdentity,
  readFileWindowFully,
} from "@openclaw/fs-safe/advanced";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import type {
  SessionFileBrowserEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  getAgentWorkspaceAccess,
  type AgentWorkspaceAccess,
} from "../../agents/workspace-access.js";
import { root as fsSafeRoot, FsSafeError, type ReadResult } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { logWarn } from "../../logger.js";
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
export type WorkspaceListing = {
  entries: WorkspaceDirEntry[];
  skipped: string[];
};
type WorkspaceFileReadResult = {
  buffer: Buffer;
  stat: { size: number; mtimeMs: number };
  canonicalPath: string;
  readOnly?: boolean;
};

export const enqueueWorkspaceFileUpdate = createAsyncLock();

export async function openWorkspaceRoot(rootDir: string): Promise<WorkspaceRoot | undefined> {
  // Resolve the owner before trying local storage. A stopped remote binding must
  // remain unavailable rather than exposing a Gateway-side copy.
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
    return await workspaceRoot.stat(browserPath || ".");
  } catch {
    return undefined;
  }
}

function escapeDirectoryEntryName(bytes: Buffer): string {
  let escaped = "";
  for (const byte of bytes) {
    escaped +=
      byte >= 0x20 && byte <= 0x7e && byte !== 0x5c
        ? String.fromCharCode(byte)
        : `\\x${byte.toString(16).padStart(2, "0")}`;
  }
  return escaped;
}

async function listDirectorySkippingInvalidEntryNames(
  workspaceRoot: LocalWorkspaceRoot,
  browserPath: string,
): Promise<WorkspaceListing> {
  // Re-admit the requested path under the root's own read policy before any raw read.
  await workspaceRoot.stat(browserPath);
  const directory = await workspaceRoot.resolve(browserPath);
  const identity = await readDirectoryIdentity(directory);
  if (!isPathInside(workspaceRoot.rootReal, identity.realPath)) {
    throw new FsSafeError("outside-workspace", "directory is outside workspace root");
  }
  const names = await fs.readdir(identity.realPath, { encoding: "buffer" });
  const entries: WorkspaceDirEntry[] = [];
  const skipped: string[] = [];
  for (const name of names) {
    if (!isUtf8(name)) {
      skipped.push(escapeDirectoryEntryName(name));
      continue;
    }
    const decoded = name.toString("utf8");
    const stat = await fs.lstat(path.join(identity.realPath, decoded));
    entries.push({
      name: decoded,
      isFile: stat.isFile(),
      isDirectory: stat.isDirectory(),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }
  assertDirectoryIdentitySync(directory, identity);
  return { entries, skipped };
}

export async function listWorkspacePath(
  rootDir: string | WorkspaceRoot,
  browserPath: string,
  assertCurrent?: () => void,
): Promise<WorkspaceListing | undefined> {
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
      // Use listing metadata when supplied. Re-statting every child adds a
      // network round trip per entry; old nodes also reject symlink stats.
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
    return { entries: result, skipped: [] };
  }
  const requested = browserPath || ".";
  try {
    const entries = await workspaceRoot.list(requested, { withFileTypes: true });
    return { entries, skipped: [] };
  } catch (error) {
    if (!(error instanceof FsSafeError && error.code === "invalid-path")) {
      return undefined;
    }
    let listing: WorkspaceListing;
    try {
      listing = await listDirectorySkippingInvalidEntryNames(workspaceRoot, requested);
    } catch {
      throw new FsSafeError(
        "invalid-path",
        `Cannot list workspace directory ${JSON.stringify(requested)}: ${error.message}`,
        { cause: error },
      );
    }
    if (listing.skipped.length > 0) {
      logWarn(
        `workspace directory ${JSON.stringify(requested)}: skipped ${listing.skipped.length} entry name(s) that are not valid UTF-8: ${listing.skipped.join(", ")}`,
      );
    }
    return listing;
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
      // The existing remote bridge does not provide an atomic old-content CAS.
      readOnly: true,
    };
  }
  try {
    const read = await workspaceRoot.read(browserPath, { maxBytes: opts?.maxBytes });
    return {
      ...read,
      canonicalPath: workspaceRelativePath(workspaceRoot.rootReal, read.realPath),
    };
  } catch (err) {
    if (err instanceof FsSafeError && err.code === "too-large") {
      return "too-large";
    }
    return undefined;
  }
}

/** Reads only a bounded prefix after fs-safe opens and verifies the file identity. */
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
    // Do not download an oversized remote file just to sniff its prefix.
    return "unsupported";
  }
  try {
    const opened = await workspaceRoot.open(browserPath);
    await using handle = opened.handle;
    const buffer = Buffer.allocUnsafe(Math.min(maxBytes, opened.stat.size));
    const bytesRead = await readFileWindowFully(handle, buffer, 0);
    return {
      buffer: buffer.subarray(0, bytesRead),
      canonicalPath: workspaceRelativePath(workspaceRoot.rootReal, opened.realPath),
      stat: opened.stat,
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
  // Serialize every low-frequency editor save. The same physical file can be
  // exposed through path aliases or nested workspace roots, so narrower queue
  // keys can let two routes accept one stale hash and overwrite each other.
  return await enqueueWorkspaceFileUpdate<WorkspaceFileUpdateResult>(async () => {
    let current: ReadResult;
    try {
      current = await workspaceRoot.read(browserPath, { maxBytes: options?.maxBytes });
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
    await workspaceRoot.write(browserPath, content, {
      ...(typeof content === "string" ? { encoding: "utf8" as const } : {}),
      renameIdentity: "strict",
      assertBeforeMutation: assertCurrent,
    });
    const stat = await workspaceRoot.stat(browserPath);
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

/** Publishes user-selected artifacts beneath an unguessable workspace upload directory. */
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
  // Published uploads are user artifacts, not form scratch: the server reads them after answering.
  return { rootDir: path.join(root.rootReal, directory), paths };
}

export function decodeUtf8Strict(buffer: Buffer): string | undefined {
  // NUL bytes are valid UTF-8 but mark binary payloads we refuse to inline.
  if (buffer.includes(0)) {
    return undefined;
  }
  try {
    // ignoreBOM keeps a leading BOM in the decoded string so editor saves
    // round-trip the original bytes instead of silently dropping it.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return undefined;
  }
}

export function workspaceRelativePath(root: string, resolved: string): string {
  return path.relative(root, resolved).split(path.sep).join("/");
}

/** Collapses `.` segments and separators into a canonical root-relative path. */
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

/**
 * Lexical containment pre-check before any fs access; fs-safe re-verifies
 * against the realpathed root so symlinked escapes still fail later.
 */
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

/** Protocol timestamps are integer milliseconds. */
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
    path: browserPath,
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

/** Directories first, then name order — the shared browser display order. */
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
