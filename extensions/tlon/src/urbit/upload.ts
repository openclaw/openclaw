import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  buildOutboundMediaLoadOptions,
  readRemoteMediaBuffer,
  type OutboundMediaAccess,
} from "openclaw/plugin-sdk/media-runtime";
import { resolveChannelMediaLimit } from "openclaw/plugin-sdk/media-store";
import { TLON_MEDIA_FETCH_TIMEOUTS } from "../media-fetch-timeouts.js";
import { getTlonRuntime } from "../runtime.js";
import { type ClientConfig, uploadFile } from "../tlon-api.js";

/**
 * Fetch an image from a URL and upload it to Tlon storage.
 * Falls back to the original URL on error, but only after a bounded download when a cap is set.
 */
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
      maxBytes:
        maxBytes ??
        resolveChannelMediaLimit({
          // SAFETY: the runtime config is a full OpenClawConfig, read-only here.
          cfg: getTlonRuntime().config.current() as OpenClawConfig,
          channel: "tlon",
          direction: "outbound",
        }).maxBytes,
      ...TLON_MEDIA_FETCH_TIMEOUTS,
      ssrfPolicy: buildOutboundMediaLoadOptions({ mediaAccess }).ssrfPolicy,
      beforeRequest,
      requestInit: { method: "GET" },
    });
    sourceSizeVerified = true;

    const contentType = fetched.contentType || "image/png";
    const blob = new Blob([bufferToBlobPart(fetched.buffer)], { type: contentType });

    // Prefer the fetch helper's Content-Disposition name; URL path is fallback.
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
    // Media fetching can wrap the assertion error; never turn it into a URL fallback.
    if (authorityRejection) {
      throw authorityRejection.error;
    }
    assertCurrent?.();
    // Preserve link fallback only when it cannot bypass an operator's byte cap.
    if (maxBytes !== undefined && !sourceSizeVerified) {
      throw err;
    }
    console.warn(`[tlon] Failed to upload image, using original URL: ${String(err)}`);
    return imageUrl;
  }
}
