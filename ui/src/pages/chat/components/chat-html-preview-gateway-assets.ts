import type { SessionsFilesAssetsResult } from "@openclaw/gateway-protocol";
import { bytesToBase64 } from "../../../lib/bytes-base64.ts";

const ASSET_MAX_BYTES = 1024 * 1024;
const ASSETS_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

type Asset = SessionsFilesAssetsResult["assets"][number];

export async function readGatewayDocumentAssets(
  documentUrl: string,
  refs: readonly string[],
  signal?: AbortSignal,
): Promise<SessionsFilesAssetsResult> {
  let total = 0;
  const assets: Asset[] = [];
  for (const ref of refs) {
    const url = URL.parse(ref, URL.parse(documentUrl, window.location.href) ?? undefined);
    if (!url || url.origin !== window.location.origin) {
      assets.push({ ref, error: "unsupported" });
      continue;
    }
    try {
      const response = await fetch(url, { credentials: "same-origin", signal });
      if (!response.ok) {
        assets.push({ ref, error: "not_found" });
        continue;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > ASSET_MAX_BYTES || total + bytes.byteLength > ASSETS_MAX_TOTAL_BYTES) {
        assets.push({ ref, error: "too_large" });
        continue;
      }
      total += bytes.byteLength;
      const mimeType =
        response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
      assets.push({ ref, mimeType, content: bytesToBase64(bytes) });
    } catch {
      signal?.throwIfAborted();
      assets.push({ ref, error: "not_found" });
    }
  }
  return { assets };
}
