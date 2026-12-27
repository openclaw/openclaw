import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import {
  buildOutboundMediaLoadOptions,
  MAX_IMAGE_BYTES,
  readRemoteMediaBuffer,
  type OutboundMediaAccess,
} from "openclaw/plugin-sdk/media-runtime";
import { resolveTlonMediaFetchTimeouts } from "../media-fetch-timeouts.js";
import { type ClientConfig, uploadFile } from "../tlon-api.js";

export async function uploadImageFromUrl(
  imageUrl: string,
  clientConfig: ClientConfig,
  maxBytes?: number,
  mediaAccess?: OutboundMediaAccess,
): Promise<string> {
  let sourceSizeVerified = false;
  const assertCurrent = clientConfig.assertDirectAdapterHandoff;
  let authorityRejection: { error: unknown } | undefined;
  const beforeRequest = assertCurrent
    ? () => {
        try {
          return assertCurrent();
        } catch (error) {
          authorityRejection ??= { error };
          throw error;
        }
      }
    : undefined;
  try {
    const url = new URL(imageUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("Tlon image URL must use HTTP or HTTPS");
    }

    const fetched = await readRemoteMediaBuffer({
      url: imageUrl,
      maxBytes: Math.min(maxBytes ?? MAX_IMAGE_BYTES, MAX_IMAGE_BYTES),
      ...resolveTlonMediaFetchTimeouts(clientConfig.cfg),
      ssrfPolicy: buildOutboundMediaLoadOptions({ mediaAccess }).ssrfPolicy,
      beforeRequest,
      requestInit: { method: "GET" },
    });
    sourceSizeVerified = true;

    const contentType = fetched.contentType || "image/png";
    const blob = new Blob([bufferToBlobPart(fetched.buffer)], { type: contentType });

    const fileName =
      fetched.fileName?.trim() ||
      url.pathname.split("/").pop()?.trim() ||
      `upload-${Date.now()}.png`;

    const result = await uploadFile(
      { blob, fileName, contentType },
      { ...clientConfig, assertDirectAdapterHandoff: beforeRequest },
    );

    return result.url;
  } catch (err) {
    if (authorityRejection) {
      throw authorityRejection.error;
    }
    assertCurrent?.();
    if (maxBytes !== undefined && !sourceSizeVerified) {
      throw err;
    }
    console.warn(`[tlon] Failed to upload image, using original URL: ${String(err)}`);
    return imageUrl;
  }
}
