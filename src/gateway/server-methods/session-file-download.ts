import { lstat } from "node:fs/promises";
import { readFileWindowFully } from "@openclaw/fs-safe/advanced";
import { WORKSPACE_DOWNLOAD_CHUNK_BYTES } from "../workspace-file-limits.js";
import { resolveSessionFileReadTarget } from "./session-file-read.js";
import { getSessionWorkspaceFile, type LoadedSessionFiles } from "./workspace-files.js";
import { literalWorkspaceRelativePath, openWorkspaceRoot } from "./workspace-fs.js";

function sessionFileIdentity(
  realPath: string,
  stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
): string {
  return JSON.stringify([realPath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
}

async function openSessionFileDownloadHandle(
  params: LoadedSessionFiles & {
    path: string;
    assertCurrent: () => void;
  },
) {
  const { file, reason } = await getSessionWorkspaceFile({ ...params, includeContent: false });
  params.assertCurrent();
  if (!file || file.missing || !file.workspacePath) {
    return { status: "missing" as const, reason };
  }
  const target = await resolveSessionFileReadTarget(
    { ...params, fileRoot: params.root },
    literalWorkspaceRelativePath(file.workspacePath),
  );
  params.assertCurrent();
  if (!target || target === "outside_session_boundary") {
    return { status: "missing" as const };
  }
  const root = typeof target.root === "string" ? await openWorkspaceRoot(target.root) : target.root;
  if (!root) {
    return { status: "missing" as const };
  }
  if ("access" in root) {
    throw new Error("This workspace host does not support streaming downloads.");
  }
  const opened = await root.open(target.path);
  try {
    params.assertCurrent();
  } catch (error) {
    await opened.handle.close().catch(() => {});
    throw error;
  }
  return {
    status: "ok" as const,
    filename: file.name,
    size: opened.stat.size,
    identity: sessionFileIdentity(opened.realPath, opened.stat),
    opened,
  };
}

export async function readSessionFileDownloadWindow(
  params: LoadedSessionFiles & {
    path: string;
    offset?: number;
    identity?: string;
    assertCurrent: () => void;
  },
) {
  const result = await openSessionFileDownloadHandle(params);
  if (result.status !== "ok") {
    return result;
  }
  const { opened, filename, size, identity } = result;
  await using handle = opened.handle;
  if (params.identity !== undefined && params.identity !== identity) {
    throw new Error("Session file changed during download; retry the download.");
  }
  const bytes = Buffer.allocUnsafe(
    params.offset === undefined
      ? 0
      : Math.min(WORKSPACE_DOWNLOAD_CHUNK_BYTES, Math.max(0, size - params.offset)),
  );
  if (
    params.offset !== undefined &&
    (await readFileWindowFully(handle, bytes, params.offset)) !== bytes.length
  ) {
    throw new Error("Session file changed during download; retry the download.");
  }
  params.assertCurrent();
  return {
    status: "ok" as const,
    filename,
    size,
    identity,
    data: bytes.toString("base64"),
  };
}

export async function* streamLocalSessionFile(
  params: LoadedSessionFiles & {
    path: string;
    identity: string;
    start: number;
    end: number;
    signal: AbortSignal;
    assertCurrent: () => void;
  },
): AsyncGenerator<Uint8Array> {
  const { identity, start, end, signal, assertCurrent } = params;
  signal.throwIfAborted();
  assertCurrent();
  const result = await openSessionFileDownloadHandle(params);
  if (result.status !== "ok") {
    throw new Error("Session file became unavailable during download.");
  }
  const { opened } = result;
  await using handle = opened.handle;
  if (result.identity !== identity) {
    throw new Error("Session file became unavailable during download.");
  }
  for (let offset = start; offset < end;) {
    signal.throwIfAborted();
    assertCurrent();
    const chunkBytes = Math.min(WORKSPACE_DOWNLOAD_CHUNK_BYTES, end - offset);
    const bytes = Buffer.allocUnsafe(chunkBytes);
    if ((await readFileWindowFully(handle, bytes, offset)) !== chunkBytes) {
      throw new Error("Session file changed during download; retry the download.");
    }
    const [afterStat, pathStat] = await Promise.all([handle.stat(), lstat(opened.realPath)]);
    if (
      sessionFileIdentity(opened.realPath, afterStat) !== identity ||
      sessionFileIdentity(opened.realPath, pathStat) !== identity
    ) {
      throw new Error("Session file changed during download; retry the download.");
    }
    signal.throwIfAborted();
    assertCurrent();
    yield bytes;
    offset += chunkBytes;
  }
}
