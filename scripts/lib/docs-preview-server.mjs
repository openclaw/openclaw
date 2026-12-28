import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".md": "text/markdown; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
};

export async function createDocsPreviewServer(directory) {
  const root = await realpath(directory);
  return createServer(async (request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    try {
      const url = new URL(request.url.replace(/^\/+/, "/"), "http://127.0.0.1");
      const pathname = decodeURIComponent(url.pathname);
      const file = await realpath(
        path.join(root, pathname, pathname.endsWith("/") ? "index.html" : ""),
      );
      const relative = path.relative(root, file);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        response.writeHead(404).end();
        return;
      }
      const info = await stat(file);
      if (info.isDirectory() && !url.pathname.endsWith("/")) {
        // Browsers resolve relative assets against the trailing slash of a published route.
        response.writeHead(301, { Location: `${url.pathname}/${url.search}` }).end();
        return;
      }
      if (!info.isFile()) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        "Content-Type":
          contentTypes[path.extname(file).toLowerCase()] ?? "application/octet-stream",
        "Content-Length": info.size,
      });
      if (request.method === "HEAD") response.end();
      else await pipeline(createReadStream(file), response);
    } catch (error) {
      if (response.destroyed || response.headersSent) return;
      const malformed =
        error instanceof URIError ||
        error.code === "ERR_INVALID_URL" ||
        error.code === "ERR_INVALID_ARG_VALUE";
      response
        .writeHead(
          malformed ? 400 : ["ENOENT", "ENOTDIR", "EACCES"].includes(error.code) ? 404 : 500,
        )
        .end();
    }
  });
}
