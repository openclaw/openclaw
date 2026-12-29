import { open, readdir, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { parseHttpDateInstant } from "../../packages/ai/src/internal/retry-after.ts";

const contentTypes = {
  ".aac": "audio/aac",
  ".apng": "image/apng",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".md": "text/markdown; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".ogv": "video/ogg",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".tgz": "application/x-tar",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".weba": "audio/webm",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
};

async function previewEntry(root, candidate) {
  try {
    const file = await realpath(candidate);
    const relative = path.relative(root, file);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return undefined;
    }
    return { file, extension: path.extname(candidate).toLowerCase(), info: await stat(file) };
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) {
      return undefined;
    }
    throw error;
  }
}

async function directoryListing(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
  const links = entries.map((entry) => {
    const suffix = entry.isDirectory() ? "/" : "";
    const label = entry.name
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    return `<li><a href="${encodeURIComponent(entry.name)}${suffix}">${label}${suffix}</a></li>`;
  });
  return `<!doctype html><meta charset="utf-8"><title>Directory listing</title><ul>${links.join("\n")}</ul>`;
}

export async function createStaticDirectoryServer(directory) {
  const root = await realpath(directory);
  async function serve(request, response) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const url = new URL(request.url.replace(/^\/+/, "/"), "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);
    let entry = await previewEntry(root, path.join(root, pathname));
    if (entry?.info.isDirectory()) {
      if (!url.pathname.endsWith("/")) {
        const location = `${url.pathname.replace(/^\/+/, "/")}/${url.search}`;
        response.writeHead(301, { Location: location }).end();
        return;
      }
      const indexDirectory = entry.file;
      for (const index of ["index.html", "index.htm"]) {
        entry = await previewEntry(root, path.join(indexDirectory, index));
        if (entry?.info.isFile()) {
          break;
        }
      }
      if (!entry?.info.isFile()) {
        const html = await directoryListing(indexDirectory);
        response
          .writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": Buffer.byteLength(html),
          })
          .end(request.method === "HEAD" ? undefined : html);
        return;
      }
    }
    if (!entry?.info.isFile()) {
      response.writeHead(404).end();
      return;
    }
    const handle = await open(entry.file, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        response.writeHead(404).end();
        return;
      }
      const modified = info.mtime.toUTCString();
      const date = request.headers["if-modified-since"];
      const since = date ? parseHttpDateInstant(date) : undefined;
      const modifiedMs = Math.floor(info.mtimeMs / 1_000) * 1_000;
      if (
        since !== undefined &&
        !("if-none-match" in request.headers) &&
        (since.leapSecond ? modifiedMs < since.timestampMs : modifiedMs <= since.timestampMs)
      ) {
        response.writeHead(304, { "Last-Modified": modified }).end();
        return;
      }
      response.writeHead(200, {
        "Content-Type": contentTypes[entry.extension] ?? "application/octet-stream",
        "Content-Length": info.size,
        "Last-Modified": modified,
      });
      if (request.method === "HEAD") {
        response.end();
      } else {
        await pipeline(handle.createReadStream(), response);
      }
    } finally {
      await handle.close();
    }
  }
  return createServer({ joinDuplicateHeaders: true }, (request, response) => {
    response.once("finish", () => {
      console.error(
        "%s %d",
        JSON.stringify(`${request.method} ${request.url} HTTP/${request.httpVersion}`),
        response.statusCode,
      );
    });
    serve(request, response).catch((/** @type {unknown} */ error) => {
      if (response.destroyed || response.headersSent) {
        return;
      }
      const code =
        error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code
          : "";
      const malformed =
        error instanceof URIError || code === "ERR_INVALID_URL" || code === "ERR_INVALID_ARG_VALUE";
      response
        .writeHead(malformed ? 400 : ["ENOENT", "ENOTDIR", "EACCES"].includes(code) ? 404 : 500)
        .end();
    });
  });
}
