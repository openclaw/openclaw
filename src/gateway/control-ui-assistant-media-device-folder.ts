import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { detectMime, kindFromMime } from "@openclaw/media-core/mime";
import { startsWithSvgRootElement } from "../../packages/gateway-protocol/src/svg-image.js";
import { buildAssistantMediaContentDisposition } from "./assistant-media-content-disposition.js";
import {
  createAssistantMediaTicket,
  type resolveAssistantMediaPolicy,
} from "./assistant-media-policy.js";
import { respondNotFound } from "./control-ui-http-utils.js";
import { resolveByteResponse, writeByteHeaders } from "./http-byte-range.js";
import { applyHttpImageContentSecurityPolicy } from "./http-image-response.js";
import {
  DeviceFolderLiteralNameError,
  DeviceFolderOfflineError,
  resolveDeviceFolderWorkspaceAccess,
} from "./server-methods/session-repository-workspace-access.js";
import { streamSessionFileWindows } from "./server-methods/sessions-file-download.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { literalWorkspaceRelativePath } from "./server-methods/workspace-fs.js";
import { WORKSPACE_DOWNLOAD_CHUNK_BYTES } from "./workspace-file-limits.js";

type MediaPolicy = NonNullable<Awaited<ReturnType<typeof resolveAssistantMediaPolicy>>>;
type DeviceFolder = { deviceId: string; path: string };
type WorkerContext = Pick<
  GatewayRequestContext,
  "workerSessionPlacementService" | "workerEnvironmentService" | "nodeRegistry"
>;

function folderPath(folder: Pick<DeviceFolder, "path">) {
  return path.posix.isAbsolute(folder.path) ? path.posix : path.win32;
}

function resolveDevicePath(source: string, folder: DeviceFolder): string {
  const paths = folderPath(folder);
  const drivePath =
    paths === path.win32 && /^[\\/][a-z]:[\\/]/i.test(source) ? source.slice(1) : source;
  return paths.resolve(folder.path, drivePath);
}

export function resolveDeviceFolderMediaSource(source: string, folder: DeviceFolder): string {
  return folderPath(folder).resolve(folder.path, source);
}

export function liveWorkspaceAssetPath(
  documentPath: string,
  relativePath: string,
  folder: Pick<DeviceFolder, "path">,
): string | undefined {
  const document =
    folderPath(folder) === path.win32 ? documentPath.replaceAll("\\", "/") : documentPath;
  if (deviceFolderHomeReference(documentPath, folder)) {
    const fromHome = path.posix.join(path.posix.dirname(document.slice(2)), relativePath);
    return fromHome === "." ? undefined : `~/${fromHome}`;
  }
  const joined = path.posix.join(path.posix.dirname(document), relativePath);
  return path.posix.isAbsolute(joined) ||
    folderPath(folder).isAbsolute(joined) ||
    joined === ".." ||
    joined.startsWith("../")
    ? undefined
    : literalWorkspaceRelativePath(joined);
}

export function deviceFolderAbsolutePath(source: string, folder: DeviceFolder): string | undefined {
  const paths = folderPath(folder);
  if (!paths.isAbsolute(source)) {
    return undefined;
  }
  const resolved = resolveDevicePath(source, folder);
  return paths === path.win32
    ? resolved.replace(/^[a-z]:/, (drive) => drive.toUpperCase())
    : resolved;
}

export function deviceFolderHomeReference(
  source: string,
  folder: Pick<DeviceFolder, "path">,
): string | undefined {
  const separator = folderPath(folder) === path.win32 ? /^~(?:$|[\\/])/ : /^~(?:$|\/)/;
  return separator.test(source) ? source : undefined;
}

export function deviceFolderRelativePath(source: string, folder: DeviceFolder): string | undefined {
  const home = deviceFolderHomeReference(source, folder);
  if (home) {
    return home;
  }
  const paths = folderPath(folder);
  if (!paths.isAbsolute(source)) {
    return undefined;
  }
  const relative = paths.relative(folder.path, resolveDevicePath(source, folder));
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(relative)
  ) {
    return undefined;
  }
  return literalWorkspaceRelativePath(relative.split(paths.sep).join("/"));
}

class DeviceFolderMediaError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable?: boolean,
  ) {
    super(message);
  }
}

const offline = () => new DeviceFolderMediaError("attachment-unavailable", "Device offline", true);
const unavailable = () =>
  new DeviceFolderMediaError("attachment-unavailable", "Attachment unavailable", true);

async function openDeviceFolderMedia(
  source: string,
  policy: MediaPolicy,
  folder: DeviceFolder,
  context: WorkerContext | undefined,
  assertCurrent: () => void,
  signal: AbortSignal,
) {
  const relative = deviceFolderRelativePath(source, folder);
  const loaded = policy.readSession();
  if (!relative || !loaded?.entry) {
    throw new DeviceFolderMediaError("blocked-local-file", "Blocked local file");
  }
  let access: Awaited<ReturnType<typeof resolveDeviceFolderWorkspaceAccess>>;
  try {
    access = await resolveDeviceFolderWorkspaceAccess(
      { agentId: loaded.agentId, canonicalKey: loaded.canonicalKey, entry: loaded.entry },
      context,
      assertCurrent,
    );
  } catch (error) {
    throw error instanceof DeviceFolderOfflineError ? offline() : unavailable();
  }
  if (!access) {
    throw new DeviceFolderMediaError("blocked-local-file", "Blocked local file");
  }
  const session = access;
  const read = async (
    offset: number | undefined,
    identity: string | undefined,
    abort: AbortSignal,
  ) => {
    try {
      return await session.inspect(
        "download",
        { path: relative, files: [], offset, identity },
        undefined,
        abort,
      );
    } catch (error) {
      try {
        if (!(error instanceof DeviceFolderOfflineError)) {
          session.assertCurrent();
        }
      } catch (fence) {
        throw fence instanceof DeviceFolderOfflineError ? offline() : unavailable();
      }
      if (error instanceof DeviceFolderLiteralNameError) {
        throw new DeviceFolderMediaError("attachment-unavailable", error.message, false);
      }
      throw error instanceof DeviceFolderOfflineError ? offline() : unavailable();
    }
  };
  try {
    const first = await read(undefined, undefined, signal);
    if (first.status !== "ok") {
      throw new DeviceFolderMediaError("file-not-found", "File not found");
    }
    const { identity, size, filename } = first;
    const windows = (start: number, end: number, abort: AbortSignal) =>
      streamSessionFileWindows({
        read: (offset, expected) => read(offset, expected, abort),
        identity,
        size,
        start,
        end,
        signal: abort,
        assertCurrent,
      });
    const firstWindowChunks: Buffer[] = [];
    for await (const chunk of windows(0, Math.min(size, WORKSPACE_DOWNLOAD_CHUNK_BYTES), signal)) {
      firstWindowChunks.push(chunk);
    }
    const firstWindow = Buffer.concat(firstWindowChunks);
    const bytes = async function* (start: number, end: number, abort: AbortSignal) {
      let offset = start;
      if (offset < firstWindow.length) {
        abort.throwIfAborted();
        assertCurrent();
        yield firstWindow.subarray(offset, Math.min(end, firstWindow.length));
        offset = firstWindow.length;
      }
      if (offset < end) {
        yield* windows(offset, end, abort);
      }
    };
    const head = firstWindow.subarray(0, 8192);
    const mimeType =
      (startsWithSvgRootElement(head.toString("utf8"))
        ? "image/svg+xml"
        : await detectMime({ buffer: head, filePath: filename })) ?? "application/octet-stream";
    return { filename, size, mimeType, bytes, release: () => session[Symbol.dispose]() };
  } catch (error) {
    session[Symbol.dispose]();
    throw error;
  }
}

export async function respondDeviceFolderAssistantMedia(params: {
  req: IncomingMessage;
  res: ServerResponse;
  source: string;
  policy: MediaPolicy;
  folder: DeviceFolder;
  agentId: string | undefined;
  context: WorkerContext | undefined;
  isMetaRequest: boolean;
  signal: AbortSignal;
  assertCurrent: () => void;
  publishResponse: (publish: () => void) => Promise<void>;
  sendJson: (status: number, body: unknown) => void;
}): Promise<void> {
  const { req, res, policy } = params;
  let media: Awaited<ReturnType<typeof openDeviceFolderMedia>>;
  try {
    media = await openDeviceFolderMedia(
      params.source,
      policy,
      params.folder,
      params.context,
      params.assertCurrent,
      params.signal,
    );
  } catch (error) {
    if (!params.isMetaRequest) {
      respondNotFound(res);
      return;
    }
    const failure =
      error instanceof DeviceFolderMediaError
        ? {
            available: false,
            code: error.code,
            reason: error.message,
            ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
          }
        : { available: false, code: "attachment-unavailable", reason: "Attachment unavailable" };
    await params
      .publishResponse(() => params.sendJson(200, failure))
      .catch(() => {
        respondNotFound(res);
      });
    return;
  }
  try {
    if (params.isMetaRequest) {
      await params.publishResponse(() =>
        params.sendJson(200, {
          available: true,
          mimeType: media.mimeType,
          sizeBytes: media.size,
          ...createAssistantMediaTicket({
            source: params.source,
            agentId: params.agentId,
            session: policy.session,
            ...(policy.messageId ? { messageId: policy.messageId } : {}),
            reader: policy.reader,
          }),
        }),
      );
      return;
    }
    const byteResponse = resolveByteResponse({
      file: { size: media.size },
      method: req.method,
      request: req,
    });
    const body =
      req.method === "HEAD" ||
      byteResponse.kind === "not-modified" ||
      byteResponse.kind === "unsatisfiable"
        ? undefined
        : {
            start: byteResponse.kind === "partial" ? byteResponse.range.start : 0,
            end: byteResponse.kind === "partial" ? byteResponse.range.end + 1 : media.size,
          };
    await params.publishResponse(() => {
      if (kindFromMime(media.mimeType) === "image") {
        applyHttpImageContentSecurityPolicy(res);
      }
      res.setHeader("Content-Type", media.mimeType);
      res.setHeader(
        "Content-Disposition",
        buildAssistantMediaContentDisposition(media.filename, media.mimeType),
      );
      res.setHeader("Cache-Control", "no-cache");
      writeByteHeaders(res, byteResponse);
    });
    if (!body) {
      res.end();
      return;
    }
    await pipeline(
      async function* (options?: { signal?: AbortSignal }) {
        yield* media.bytes(body.start, body.end, options?.signal ?? params.signal);
      },
      res,
      { signal: params.signal },
    );
  } catch {
    if (!res.headersSent) {
      respondNotFound(res);
    } else {
      res.destroy();
    }
  } finally {
    media.release();
  }
}
