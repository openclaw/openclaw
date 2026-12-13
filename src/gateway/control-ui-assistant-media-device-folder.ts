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

function folderPath(folder: DeviceFolder) {
  return path.posix.isAbsolute(folder.path) ? path.posix : path.win32;
}

/** Relative references resolve in the device folder; the Gateway never resolves them locally. */
export function resolveDeviceFolderMediaSource(source: string, folder: DeviceFolder): string {
  return folderPath(folder).resolve(folder.path, source);
}

/**
 * A preview asset beside a folder-relative document, by the device's path rules:
 * a POSIX device keeps backslashes as name characters. Undefined leaves the folder.
 */
export function deviceFolderAssetPath(
  documentPath: string,
  relativePath: string,
  folder: DeviceFolder,
): string | undefined {
  const document =
    folderPath(folder) === path.win32 ? documentPath.replaceAll("\\", "/") : documentPath;
  const joined = path.posix.join(path.posix.dirname(document), relativePath);
  return path.posix.isAbsolute(joined) ||
    path.win32.isAbsolute(joined) ||
    joined === ".." ||
    joined.startsWith("../")
    ? undefined
    : literalWorkspaceRelativePath(joined);
}

/** A comparable absolute reference on the folder's device, else undefined. */
export function deviceFolderAbsolutePath(source: string, folder: DeviceFolder): string | undefined {
  const paths = folderPath(folder);
  if (!paths.isAbsolute(source)) {
    return undefined;
  }
  const resolved = paths.resolve(source);
  return paths === path.win32
    ? resolved.replace(/^[a-z]:/, (drive) => drive.toUpperCase())
    : resolved;
}

/** A home-relative reference kept verbatim for the device to expand; never the Gateway's home. */
export function deviceFolderHomeReference(
  source: string,
  folder: DeviceFolder,
): string | undefined {
  const separator = folderPath(folder) === path.win32 ? /^~(?:$|[\\/])/ : /^~(?:$|\/)/;
  return separator.test(source) ? source : undefined;
}

/** The device path of a reference inside the session's device folder, else undefined. */
export function deviceFolderRelativePath(source: string, folder: DeviceFolder): string | undefined {
  const home = deviceFolderHomeReference(source, folder);
  if (home) {
    // The device expands its own home and keeps the read inside the folder.
    return home;
  }
  const paths = folderPath(folder);
  if (!paths.isAbsolute(source)) {
    return undefined;
  }
  const relative = paths.relative(folder.path, paths.resolve(source));
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(relative)
  ) {
    return undefined;
  }
  // An in-folder name that starts with ~ is not the device's home.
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
    // Outside the session's folder: never fall back to another machine's filesystem.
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
      // A failed read reports offline only when the device fence says so.
      try {
        if (!(error instanceof DeviceFolderOfflineError)) {
          session.assertCurrent();
        }
      } catch (fence) {
        throw fence instanceof DeviceFolderOfflineError ? offline() : unavailable();
      }
      if (error instanceof DeviceFolderLiteralNameError) {
        // Retrying the same device cannot open the right file; keep the remedy visible.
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
    // The type probe reads one whole device window; the response serves it instead of reading it again.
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

/** Serve metadata or bytes for a device-folder reference through the session's device. */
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
    // The pipeline settles when the client disconnects, including while backpressured.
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
