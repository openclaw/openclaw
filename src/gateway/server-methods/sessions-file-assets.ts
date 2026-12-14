import path from "node:path";
import { detectMime } from "@openclaw/media-core/mime";
import {
  SESSIONS_FILES_ASSET_MAX_BYTES,
  SESSIONS_FILES_ASSETS_MAX_TOTAL_BYTES,
  type SessionFileEntry,
  type SessionsFilesAssetsResult,
} from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { resolveToCwd } from "../../agents/sessions/tools/path-utils.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";
import { resolveSessionFileReadTarget, type SessionFileReadBoundary } from "./session-file-read.js";
import { resolveRepositoryArtifactPath } from "./session-repository-artifacts.js";
import { streamSessionFileWindows } from "./sessions-file-download.js";
import { decodeUtf8Strict, readWorkspaceFile, statWorkspacePath } from "./workspace-fs.js";

type SessionWorkspaceAssetsParams = SessionFileReadBoundary & {
  path: string;
  refs: string[];
  assertCurrent?: () => void;
  repositoryFile?: (path: string) => Promise<SessionFileEntry | undefined>;
  repositoryAssetPath?: (documentPath: string, relativePath: string) => string | undefined;
  repositoryWindow?: SessionFileWindowRead;
  signal?: AbortSignal;
};

type SessionFileWindowRead = (
  path: string,
  offset?: number,
  identity?: string,
  signal?: AbortSignal,
) => Promise<
  | { status: "ok"; identity: string; size: number; data: string }
  | { status: "missing"; reason?: string }
>;

async function readRepositoryWindows(
  read: SessionFileWindowRead,
  filePath: string,
  maxBytes: number,
  assertCurrent: () => void,
  signal: AbortSignal | undefined,
): Promise<Buffer | AssetError> {
  signal?.throwIfAborted();
  const initial = await read(filePath, undefined, undefined, signal);
  signal?.throwIfAborted();
  assertCurrent();
  if (initial.status !== "ok") {
    return initial.reason === "outside_session_boundary" ? "outside_session_boundary" : "not_found";
  }
  if (maxBytes === 0 || initial.size > maxBytes) {
    return "too_large";
  }
  const chunks: Buffer[] = [];
  for await (const chunk of streamSessionFileWindows({
    read: (offset, identity, windowSignal) => read(filePath, offset, identity, windowSignal),
    identity: initial.identity,
    size: initial.size,
    start: 0,
    end: initial.size,
    signal: signal ?? new AbortController().signal,
    assertCurrent,
  })) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
type AssetError = Extract<SessionsFilesAssetsResult["assets"][number], { error: string }>["error"];

function relativeAssetPath(ref: string): string | undefined {
  const value = ref.trim();
  if (!value || value.startsWith("#")) {
    return undefined;
  }
  try {
    const decoded = decodeURIComponent((value.split(/[?#]/u, 1)[0] ?? "").replaceAll("\\", "/"));
    if (
      !decoded ||
      decoded.startsWith("/") ||
      decoded.startsWith("~") ||
      decoded.includes("\0") ||
      /^[a-z][a-z\d+.-]*:/iu.test(decoded)
    ) {
      return undefined;
    }
    return decoded;
  } catch {
    return undefined;
  }
}

async function assetMime(buffer: Buffer, filePath: string): Promise<string | undefined> {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".css" || extension === ".js" || extension === ".mjs" || extension === ".cjs") {
    return decodeUtf8Strict(buffer) === undefined
      ? undefined
      : extension === ".css"
        ? "text/css"
        : "text/javascript";
  }
  const mime = await detectMime({ buffer, filePath });
  return mime && /^(?:image|audio|video)\//u.test(mime) ? mime : undefined;
}

async function readAsset(
  params: SessionWorkspaceAssetsParams,
  relativePath: string,
  maxBytes: number,
): Promise<{ buffer: Buffer; filePath: string } | AssetError> {
  if (params.repositoryFile || params.repositoryWindow) {
    const filePath = params.repositoryAssetPath
      ? params.repositoryAssetPath(params.path, relativePath)
      : resolveRepositoryArtifactPath(
          path.posix.join(path.posix.dirname(params.path), relativePath),
        );
    if (filePath === undefined) {
      return "outside_session_boundary";
    }
    if (params.repositoryWindow) {
      const assertCurrent = () => params.assertCurrent?.();
      try {
        const buffer = await readRepositoryWindows(
          params.repositoryWindow,
          filePath,
          maxBytes,
          assertCurrent,
          params.signal,
        );
        return typeof buffer === "string" ? buffer : { buffer, filePath };
      } catch {
        params.signal?.throwIfAborted();
        assertCurrent();
        return "not_found";
      }
    }
    if (!params.repositoryFile) {
      return "not_found";
    }
    let file: SessionFileEntry | undefined;
    try {
      file = await params.repositoryFile(filePath);
    } catch {
      params.assertCurrent?.();
      return "not_found";
    }
    params.assertCurrent?.();
    if (!file || file.missing) {
      return "not_found";
    }
    const previewMaxBytes = Math.min(maxBytes, WORKSPACE_PREVIEW_MAX_BYTES);
    if (previewMaxBytes === 0 || (file.size !== undefined && file.size > previewMaxBytes)) {
      return "too_large";
    }
    if (file.previewKind === "unsupported" || file.content === undefined || !file.contentEncoding) {
      return "unsupported";
    }
    const buffer = Buffer.from(file.content, file.contentEncoding);
    return buffer.length > previewMaxBytes ? "too_large" : { buffer, filePath };
  }
  if (!params.root) {
    return "not_found";
  }
  const documentDirectory = path.dirname(resolveToCwd(params.path, params.root));
  const target = await resolveSessionFileReadTarget(
    params,
    path.resolve(documentDirectory, relativePath),
  );
  params.assertCurrent?.();
  if (!target || target === "outside_session_boundary") {
    return target ?? "not_found";
  }
  const stat = await statWorkspacePath(target.root, target.path, params.assertCurrent);
  params.assertCurrent?.();
  if (!stat?.isFile) {
    return "not_found";
  }
  if (maxBytes === 0 || stat.size > maxBytes) {
    return "too_large";
  }
  const read = await readWorkspaceFile(target.root, target.path, {
    maxBytes,
    assertCurrent: params.assertCurrent,
  });
  params.assertCurrent?.();
  return read && read !== "too-large"
    ? { buffer: read.buffer, filePath: target.absolutePath }
    : read === "too-large"
      ? "too_large"
      : "not_found";
}

export async function getSessionWorkspaceAssets(
  params: SessionWorkspaceAssetsParams,
): Promise<SessionsFilesAssetsResult> {
  const assets: SessionsFilesAssetsResult["assets"] = [];
  let remainingBytes = SESSIONS_FILES_ASSETS_MAX_TOTAL_BYTES;
  for (const ref of params.refs) {
    params.assertCurrent?.();
    const relativePath = relativeAssetPath(ref);
    if (!relativePath) {
      assets.push({ ref, error: "unsupported" });
      continue;
    }
    const read = await readAsset(
      params,
      relativePath,
      Math.min(SESSIONS_FILES_ASSET_MAX_BYTES, remainingBytes),
    );
    params.assertCurrent?.();
    if (typeof read === "string") {
      assets.push({ ref, error: read });
      continue;
    }
    const mimeType = await assetMime(read.buffer, read.filePath);
    params.assertCurrent?.();
    if (!mimeType) {
      assets.push({ ref, error: "unsupported" });
      continue;
    }
    remainingBytes -= read.buffer.length;
    assets.push({ ref, mimeType, content: read.buffer.toString("base64") });
  }
  return { assets };
}
