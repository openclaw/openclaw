import { createHash } from "node:crypto";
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
import { matchesHttpIfModifiedSince, matchesHttpIfNoneMatch } from "./http-conditional.js";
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
// Large HEAD requests retain only encoded lengths, never the compressed widget bodies.
const CONTROL_UI_HTML_COMPRESSION_LENGTH_CACHE_MAX_ENTRIES = 64;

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
const controlUiHtmlCompressionLengthCache = new Map<string, Promise<number>>();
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
  file: ControlUiRootAsset["file"];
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
      return { file, encoding: selected };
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

function compressControlUiHtml(body: string, encoding: ControlUiContentEncoding): Promise<Buffer> {
  return encoding === "br"
    ? compressBrotli(Buffer.from(body), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
    : compressGzip(Buffer.from(body), { level: 6 });
}

function cachedCompressedControlUiHtml(
  body: string,
  encoding: ControlUiContentEncoding,
  maxCachedBodyBytes = Number.POSITIVE_INFINITY,
  cache = controlUiHtmlCompressionCache,
  reuseOnly = false,
): Promise<Buffer | undefined> {
  if (Number.isFinite(maxCachedBodyBytes) && Buffer.byteLength(body, "utf8") > maxCachedBodyBytes) {
    return reuseOnly ? Promise.resolve(undefined) : compressControlUiHtml(body, encoding);
  }
  const key = `${encoding}\0${body}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  if (reuseOnly) {
    return Promise.resolve(undefined);
  }

  // Share in-flight encodes and keep this cache bounded by entries. Callers
  // with dynamic documents can also cap cacheable body bytes; large hashed
  // assets use build-time sidecars instead.
  const compression = getOrCreatePromise(cache, key, () => compressControlUiHtml(body, encoding), {
    cacheRejections: false,
  });
  pruneMapToMaxSize(cache, CONTROL_UI_HTML_COMPRESSION_CACHE_MAX_ENTRIES);
  return compression;
}

function cachedCompressedControlUiHtmlLength(
  body: string,
  encoding: ControlUiContentEncoding,
  etag: string,
): Promise<number> {
  const key = `${encoding}\0${etag}`;
  const cached = controlUiHtmlCompressionLengthCache.get(key);
  if (cached) {
    controlUiHtmlCompressionLengthCache.delete(key);
    controlUiHtmlCompressionLengthCache.set(key, cached);
    return cached;
  }
  const length = getOrCreatePromise(
    controlUiHtmlCompressionLengthCache,
    key,
    async () => (await compressControlUiHtml(body, encoding)).byteLength,
    { cacheRejections: false },
  );
  pruneMapToMaxSize(
    controlUiHtmlCompressionLengthCache,
    CONTROL_UI_HTML_COMPRESSION_LENGTH_CACHE_MAX_ENTRIES,
  );
  return length;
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

export function respondControlUiNotAcceptable(res: ServerResponse, message = "Not Acceptable") {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Accept-Encoding");
  respondPlainText(res, 406, message);
}

export async function sendControlUiHtmlBody(
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  isCurrent?: () => boolean,
  options: {
    conditional?: boolean;
    head?: boolean;
    ingressCheck?: "current" | "cancellation-only";
    maxCachedBodyBytes?: number;
    compressionCache?: Map<string, Promise<Buffer>>;
    cacheCompressedBody?: boolean;
    etag?: string;
    notAcceptableMessage?: string;
  } = {},
) {
  const encoding = resolveControlUiHtmlEncoding(req);
  if (encoding === "not-acceptable") {
    respondControlUiNotAcceptable(res, options.notAcceptableMessage);
    return;
  }
  setControlUiEncodingHeaders(res, "index.html", encoding);
  const etag = options.conditional
    ? (options.etag ?? `W/"${createHash("sha256").update(body, "utf8").digest("base64url")}"`)
    : undefined;
  if (etag) {
    res.setHeader("ETag", etag);
  }

  const assertCurrent = () => {
    const ingress = getRemoteControlUiIngressContext(req);
    if (ingress) {
      if (options.ingressCheck === "cancellation-only") {
        ingress.signal.throwIfAborted();
      } else {
        assertRemoteControlUiIngressCurrent(ingress);
      }
    }
    if (isCurrent && !isCurrent()) {
      res.removeHeader("Content-Encoding");
      res.removeHeader("ETag");
      res.setHeader("Cache-Control", "no-store");
      res.removeHeader("Content-Security-Policy");
      res.removeHeader("X-OpenClaw-Session-Entry");
      respondPlainText(
        res,
        403,
        "Session access changed. Reload the conversation or log in again.",
      );
      return false;
    }
    return true;
  };

  if (etag && matchesHttpIfNoneMatch(req.headers["if-none-match"], etag)) {
    if (!assertCurrent()) {
      return;
    }
    res.statusCode = 304;
    res.end();
    return;
  }

  let encoded: string | Buffer | undefined;
  let encodedLength: number | undefined;
  try {
    if (encoding === "identity") {
      encoded = body;
    } else if (options.head) {
      const cached =
        options.cacheCompressedBody === false
          ? undefined
          : await cachedCompressedControlUiHtml(
              body,
              encoding,
              options.maxCachedBodyBytes,
              options.compressionCache,
              true,
            );
      if (cached !== undefined) {
        encoded = cached;
      } else if (options.conditional) {
        const maxCachedBodyBytes = options.maxCachedBodyBytes ?? Number.POSITIVE_INFINITY;
        if (options.cacheCompressedBody === false) {
          encodedLength = (await compressControlUiHtml(body, encoding)).byteLength;
        } else if (
          Number.isFinite(maxCachedBodyBytes) &&
          Buffer.byteLength(body, "utf8") > maxCachedBodyBytes
        ) {
          const lengthKey =
            options.etag ?? `W/"${createHash("sha256").update(body, "utf8").digest("base64url")}"`;
          encodedLength = await cachedCompressedControlUiHtmlLength(body, encoding, lengthKey);
        } else {
          encoded = await cachedCompressedControlUiHtml(
            body,
            encoding,
            options.maxCachedBodyBytes,
            options.compressionCache,
          );
        }
      }
    } else if (options.cacheCompressedBody === false) {
      encoded = await compressControlUiHtml(body, encoding);
    } else {
      encoded = await cachedCompressedControlUiHtml(
        body,
        encoding,
        options.maxCachedBodyBytes,
        options.compressionCache,
      );
    }
  } catch (error) {
    res.removeHeader("Content-Encoding");
    res.removeHeader("ETag");
    res.removeHeader("Content-Length");
    res.setHeader("Cache-Control", "no-store");
    throw error;
  }
  if (encoded === undefined && encodedLength === undefined) {
    if (!assertCurrent()) {
      return;
    }
    res.removeHeader("Content-Length");
    res.end();
    return;
  }
  if (!assertCurrent()) {
    return;
  }
  if (options.conditional) {
    res.setHeader("Content-Length", String(encodedLength ?? Buffer.byteLength(encoded!)));
  }
  res.end(options.head ? undefined : encoded);
}
