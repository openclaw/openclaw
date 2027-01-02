import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import {
  resolveHttpContentEncodings,
  type HttpContentEncoding as ControlUiContentEncoding,
  type HttpRepresentationEncoding as ControlUiRepresentationEncoding,
} from "../infra/http-content-encoding.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { buildMlDsaWorkerCspHeader, buildPdfPreviewWorkerCspHeader } from "./control-ui-csp.js";
import { isControlUiCompressibleAsset, type ControlUiRootAsset } from "./control-ui-file.js";
import { respondPlainText } from "./control-ui-http-utils.js";
import { matchesHttpIfModifiedSince } from "./http-conditional.js";
import {
  getRemoteControlUiIngressContext,
  assertRemoteControlUiIngressCurrent,
} from "./ingress-attribution.js";
import type { ControlUiRootState } from "./server-control-ui-root.js";

const CONTROL_UI_ASSETS_MISSING_MESSAGE =
  "Web app assets not found. Build them with `pnpm ui:build` (auto-installs UI deps), or run `pnpm ui:dev` during development.";

const CONTROL_UI_IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const CONTROL_UI_HTML_COMPRESSION_CACHE_MAX_ENTRIES = 4;
const ML_DSA_WORKER_ASSET = /^assets\/ml-dsa\.worker-[\w-]+\.js$/u;

const CONTROL_UI_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};

export function isControlUiStaticAssetExtension(extension: string): boolean {
  return extension !== ".html" && Object.hasOwn(CONTROL_UI_CONTENT_TYPES, extension);
}

type ControlUiEncodingSelection = ControlUiRepresentationEncoding | "not-acceptable";

const CONTROL_UI_DYNAMIC_ENCODINGS = new Set<ControlUiContentEncoding>(["br", "gzip"]);
const controlUiHtmlCompressionCache = new Map<string, Promise<Buffer>>();
const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);

export function resolveControlUiHtmlEncoding(req: IncomingMessage): ControlUiEncodingSelection {
  return (
    resolveHttpContentEncodings(
      req.headers?.["accept-encoding"],
      CONTROL_UI_DYNAMIC_ENCODINGS,
    )[0] ?? "not-acceptable"
  );
}

type ControlUiRepresentation = {
  file?: ControlUiRootAsset["file"];
  encoding?: ControlUiContentEncoding;
};

export function resolveControlUiAssetEncodings(params: {
  req: IncomingMessage;
  contentPath: string;
  precompressed: boolean;
}): ControlUiRepresentationEncoding[] {
  return resolveHttpContentEncodings(
    params.req.headers?.["accept-encoding"],
    params.precompressed && isControlUiCompressibleAsset(params.contentPath)
      ? CONTROL_UI_DYNAMIC_ENCODINGS
      : new Set<ControlUiContentEncoding>(),
  );
}

function resolveControlUiRepresentation(
  asset: ControlUiRootAsset,
  encodings: readonly ControlUiRepresentationEncoding[],
): ControlUiRepresentation | null {
  for (const selected of encodings) {
    if (selected === "identity") {
      return { file: asset.file };
    }
    const file = asset[selected];
    if (file instanceof Error) {
      throw file;
    }
    if (file) {
      return { file: file === "pending" ? undefined : file, encoding: selected };
    }
  }
  return null;
}

function setControlUiEncodingHeaders(
  res: ServerResponse,
  filePath: string,
  encoding: ControlUiRepresentationEncoding,
) {
  res.setHeader("Vary", "Accept-Encoding");
  if (!isControlUiCompressibleAsset(filePath)) {
    return;
  }
  if (encoding !== "identity") {
    res.setHeader("Content-Encoding", encoding);
  }
}

function setControlUiFileHeaders(
  res: ServerResponse,
  filePath: string,
  options?: {
    immutable?: boolean;
    cacheControl?: string;
    encoding?: ControlUiContentEncoding;
    lastModifiedMs?: number;
  },
) {
  const extension = path.extname(filePath).toLowerCase();
  res.setHeader("Content-Type", CONTROL_UI_CONTENT_TYPES[extension] ?? "application/octet-stream");
  res.setHeader(
    "Cache-Control",
    options?.cacheControl ?? (options?.immutable ? CONTROL_UI_IMMUTABLE_CACHE_CONTROL : "no-cache"),
  );
  if (options?.lastModifiedMs !== undefined) {
    res.setHeader("Last-Modified", new Date(options.lastModifiedMs).toUTCString());
  }
  setControlUiEncodingHeaders(res, filePath, options?.encoding ?? "identity");
}

function isControlUiFileUnmodified(
  req: IncomingMessage,
  lastModifiedMs: number,
  nowMs = Date.now(),
): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return false;
  }
  const ifNoneMatch = req.headers?.["if-none-match"];
  if (ifNoneMatch !== undefined) {
    return ifNoneMatch.trim() === "*";
  }
  return matchesHttpIfModifiedSince(req, lastModifiedMs, nowMs);
}

function respondControlUiNotModified(
  res: ServerResponse,
  options: { immutable?: boolean; cacheControl?: string; lastModifiedMs: number },
) {
  res.statusCode = 304;
  res.setHeader(
    "Cache-Control",
    options.cacheControl ?? (options.immutable ? CONTROL_UI_IMMUTABLE_CACHE_CONTROL : "no-cache"),
  );
  res.setHeader("Last-Modified", new Date(options.lastModifiedMs).toUTCString());
  res.setHeader("Vary", "Accept-Encoding");
  res.end();
}

export function respondHeadForControlUiFile(
  res: ServerResponse,
  filePath: string,
  options?: {
    immutable?: boolean;
    cacheControl?: string;
    encoding?: ControlUiContentEncoding;
    contentLength?: number;
    lastModifiedMs?: number;
  },
) {
  res.statusCode = 200;
  setControlUiFileHeaders(res, filePath, options);
  if (options?.contentLength !== undefined) {
    res.setHeader("Content-Length", String(options.contentLength));
  }
  res.end();
}

function serveControlUiAsset(
  res: ServerResponse,
  filePath: string,
  body: Buffer,
  options?: {
    immutable?: boolean;
    cacheControl?: string;
    encoding?: ControlUiContentEncoding;
    lastModifiedMs?: number;
  },
) {
  setControlUiFileHeaders(res, filePath, options);
  res.end(body);
}

export function respondControlUiStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  asset: ControlUiRootAsset,
  options: {
    fileRel: string;
    encodings: readonly ControlUiRepresentationEncoding[];
    immutable: boolean;
  },
): boolean {
  const originatedAtMs = Date.now();
  const lastModifiedMs = Math.floor(Math.min(asset.file.mtimeMs, originatedAtMs) / 1_000) * 1_000;
  const representation = resolveControlUiRepresentation(asset, options.encodings);
  if (!representation) {
    respondControlUiNotAcceptable(res);
    return true;
  }
  let cacheControl: string | undefined;
  if (options.fileRel === "pdf-preview-worker.js") {
    const ingress = getRemoteControlUiIngressContext(req);
    assertRemoteControlUiIngressCurrent(ingress);
    res.setHeader("Content-Security-Policy", buildPdfPreviewWorkerCspHeader(ingress));
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    if (ingress) {
      cacheControl = "private, no-store";
    }
  }
  if (ML_DSA_WORKER_ASSET.test(options.fileRel)) {
    res.setHeader("Content-Security-Policy", buildMlDsaWorkerCspHeader());
  }
  const headers = {
    immutable: options.immutable,
    cacheControl,
    encoding: representation.encoding,
    lastModifiedMs,
  };
  if (isControlUiFileUnmodified(req, lastModifiedMs, originatedAtMs)) {
    respondControlUiNotModified(res, headers);
    return true;
  }
  if (!representation.file) {
    return false;
  }
  if (req.method === "HEAD") {
    respondHeadForControlUiFile(res, options.fileRel, {
      ...headers,
      contentLength: representation.file.size,
    });
  } else if (representation.file.body) {
    serveControlUiAsset(res, options.fileRel, representation.file.body, headers);
  } else {
    return false;
  }
  return true;
}

function cachedCompressedControlUiHtml(
  body: string,
  encoding: ControlUiContentEncoding,
): Promise<Buffer> {
  const key = `${encoding}\0${body}`;
  const cached = controlUiHtmlCompressionCache.get(key);
  if (cached) {
    controlUiHtmlCompressionCache.delete(key);
    controlUiHtmlCompressionCache.set(key, cached);
    return cached;
  }

  const compression = getOrCreatePromise(
    controlUiHtmlCompressionCache,
    key,
    () =>
      encoding === "br"
        ? compressBrotli(Buffer.from(body), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
        : compressGzip(Buffer.from(body), { level: 6 }),
    { cacheRejections: false },
  );
  pruneMapToMaxSize(controlUiHtmlCompressionCache, CONTROL_UI_HTML_COMPRESSION_CACHE_MAX_ENTRIES);
  return compression;
}

export function respondControlUiAssetsUnavailable(res: ServerResponse, root?: ControlUiRootState) {
  const message =
    root?.kind === "preparing"
      ? "Web app assets are being prepared. Try again shortly."
      : root?.kind === "failed"
        ? "Web app assets could not be prepared. Check the Gateway logs or run `openclaw doctor --fix`."
        : root?.kind === "invalid" && root.path
          ? `Web app assets not found at ${root.path}. Build them with \`pnpm ui:build\` (auto-installs UI deps), or update gateway.controlUi.root.`
          : CONTROL_UI_ASSETS_MISSING_MESSAGE;
  if (root?.kind === "preparing") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Retry-After", "1");
  }
  respondPlainText(res, 503, message);
}

export function respondControlUiNotAcceptable(res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Accept-Encoding");
  respondPlainText(res, 406, "Not Acceptable");
}

export type ControlUiHtmlEncodingResult =
  | { kind: "not-acceptable" }
  | { kind: "encoded"; encoding: ControlUiRepresentationEncoding; body: string | Buffer };

export function setControlUiHtmlEncodingHeaders(
  res: ServerResponse,
  encoding: ControlUiRepresentationEncoding,
) {
  res.setHeader("Vary", "Accept-Encoding");
  if (encoding === "identity") {
    res.removeHeader("Content-Encoding");
  } else {
    res.setHeader("Content-Encoding", encoding);
  }
}

export async function encodeControlUiHtmlBody(
  req: IncomingMessage,
  body: string,
  options?: { allowIdentityFallback?: boolean },
): Promise<ControlUiHtmlEncodingResult> {
  const encoding = resolveControlUiHtmlEncoding(req);
  if (encoding === "not-acceptable") {
    if (!options?.allowIdentityFallback) {
      return { kind: "not-acceptable" };
    }
    return { kind: "encoded", encoding: "identity", body };
  }
  if (encoding === "identity") {
    return { kind: "encoded", encoding, body };
  }
  try {
    const encoded = await cachedCompressedControlUiHtml(body, encoding);
    return { kind: "encoded", encoding, body: encoded };
  } catch {
    return { kind: "encoded", encoding: "identity", body };
  }
}

export async function sendControlUiHtmlBody(
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  isCurrent?: () => boolean,
) {
  const result = await encodeControlUiHtmlBody(req, body);
  if (result.kind === "not-acceptable") {
    respondControlUiNotAcceptable(res);
    return;
  }
  const ingress = getRemoteControlUiIngressContext(req);
  if (ingress) {
    assertRemoteControlUiIngressCurrent(ingress);
  }
  if (isCurrent && !isCurrent()) {
    res.removeHeader("Content-Encoding");
    res.setHeader("Cache-Control", "no-store");
    res.removeHeader("Content-Security-Policy");
    res.removeHeader("X-OpenClaw-Session-Entry");
    respondPlainText(res, 403, "Session access changed. Reload the conversation or log in again.");
    return;
  }
  setControlUiHtmlEncodingHeaders(res, result.encoding);
  res.end(result.body);
}
