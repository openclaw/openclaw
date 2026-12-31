import type { IncomingMessage, ServerResponse } from "node:http";
import { matchesHttpIfNoneMatch } from "./http-conditional.js";
import { createHttpImageRepresentation } from "./http-image-response.js";
import type { ManagedImageThumbnail } from "./managed-image-thumbnail-cache.js";

export function handleManagedImageThumbnailResponse(
  req: IncomingMessage,
  res: ServerResponse,
  params: { thumbnail: ManagedImageThumbnail; contentDisposition: string; cacheControl: string },
): true {
  const image = createHttpImageRepresentation(params.thumbnail.data, params.thumbnail.mimeType);
  res.setHeader("etag", image.etag);
  res.setHeader("Cache-Control", params.cacheControl);
  res.setHeader("Content-Disposition", params.contentDisposition);
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  if (matchesHttpIfNoneMatch(req.headers["if-none-match"], image.etag)) {
    res.statusCode = 304;
    res.end();
    return true;
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", image.contentType);
  res.setHeader("Content-Length", String(image.body.byteLength));
  res.end(req.method === "HEAD" ? undefined : image.body);
  return true;
}
