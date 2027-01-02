import { WORKSPACE_DOWNLOAD_CHUNK_BYTES } from "../workspace-file-limits.js";
import { resolveSessionFileReadTarget } from "./session-file-read.js";
import { getSessionWorkspaceFile, type LoadedSessionFiles } from "./workspace-files.js";
import {
  literalWorkspaceRelativePath,
  openWorkspaceRoot,
  readLocalWorkspaceFileWindow,
} from "./workspace-fs.js";

export async function readSessionFileDownloadWindow(
  params: LoadedSessionFiles & {
    path: string;
    offset?: number;
    identity?: string;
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
  const { buffer, realPath, stat } = await readLocalWorkspaceFileWindow(
    root,
    target.path,
    {
      position: params.offset ?? 0,
      length: params.offset === undefined ? 0 : WORKSPACE_DOWNLOAD_CHUNK_BYTES,
    },
    params.assertCurrent,
  );
  const identity = JSON.stringify([
    realPath,
    stat.dev,
    stat.ino,
    stat.size,
    stat.mtimeMs,
    stat.ctimeMs,
  ]);
  if (params.identity !== undefined && params.identity !== identity) {
    throw new Error("Session file changed during download; retry the download.");
  }
  if (
    params.offset !== undefined &&
    buffer.length !==
      Math.min(WORKSPACE_DOWNLOAD_CHUNK_BYTES, Math.max(0, stat.size - params.offset))
  ) {
    throw new Error("Session file changed during download; retry the download.");
  }
  params.assertCurrent();
  return {
    status: "ok" as const,
    filename: file.name,
    size: stat.size,
    identity,
    data: buffer.toString("base64"),
  };
}
