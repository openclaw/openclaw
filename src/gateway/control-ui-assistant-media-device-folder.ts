import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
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
import { resolveDeviceFolderWorkspaceAccess } from "./server-methods/session-repository-workspace-access.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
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

/** The workspace path of a reference inside the session's device folder, else undefined. */
export function deviceFolderRelativePath(source: string, folder: DeviceFolder): string | undefined {
  const paths = folderPath(folder);
  if (!paths.isAbsolute(source)) {
    return undefined;
  }
  const relative = paths.relative(folder.path, paths.resolve(source));
  return relative && !relative.startsWith("..") && !paths.isAbsolute(relative)
    ? relative.split(paths.sep).join("/")
    : undefined;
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

async function openDeviceFolderMedia(
  source: string,
  policy: MediaPolicy,
  folder: DeviceFolder,
  context: WorkerContext | undefined,
  assertCurrent: () => void,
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
      () => policy.readSession()?.entry,
    );
  } catch {
    throw new DeviceFolderMediaError("device-offline", "Device offline", true);
  }
  if (!access) {
    throw new DeviceFolderMediaError("blocked-local-file", "Blocked local file");
  }
  const session = access;
  try {
    const read = async (offset?: number, identity?: string) => {
      try {
        return await session.inspect("download", { path: relative, files: [], offset, identity });
      } catch {
        throw new DeviceFolderMediaError("device-offline", "Device offline", true);
      }
    };
    const first = await read();
    if (first.status !== "ok") {
      throw new DeviceFolderMediaError("file-not-found", "File not found");
    }
    const readWindow = async (offset: number) => {
      const current = await read(offset, first.identity);
      if (current.status !== "ok" || current.identity !== first.identity) {
        throw new DeviceFolderMediaError("file-not-found", "File not found");
      }
      const window = Buffer.from(current.data, "base64");
      if (window.length !== Math.min(WORKSPACE_DOWNLOAD_CHUNK_BYTES, first.size - offset)) {
        throw new Error("The device returned an incomplete file window.");
      }
      return window;
    };
    // The first call returns identity only; bytes come from identity-bound windows.
    const head = first.size > 0 ? await readWindow(0) : Buffer.alloc(0);
    const sniff = head.subarray(0, 8192);
    const mimeType =
      (startsWithSvgRootElement(sniff.toString("utf8"))
        ? "image/svg+xml"
        : await detectMime({ buffer: sniff, filePath: first.filename })) ??
      "application/octet-stream";
    return {
      filename: first.filename,
      size: first.size,
      mimeType,
      async *bytes(start: number, end: number, signal: AbortSignal) {
        for (let offset = start - (start % WORKSPACE_DOWNLOAD_CHUNK_BYTES); offset < end;) {
          signal.throwIfAborted();
          const window = offset === 0 ? head : await readWindow(offset);
          yield window.subarray(Math.max(0, start - offset), Math.min(window.length, end - offset));
          offset += window.length;
        }
      },
      release: () => session[Symbol.dispose](),
    };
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
            ...(error.retryable ? { retryable: true } : {}),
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
    if (body) {
      for await (const chunk of media.bytes(body.start, body.end, params.signal)) {
        params.assertCurrent();
        if (!res.write(chunk)) {
          await once(res, "drain");
        }
      }
    }
    res.end();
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
