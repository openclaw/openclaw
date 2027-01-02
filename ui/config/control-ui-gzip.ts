import { brotliCompressSync, constants } from "node:zlib";
import { gzip } from "libdeflate";

export function gzipControlUiAsset(body: Uint8Array) {
  return gzip(body, 12);
}

export function compressControlUiAssetOnRequest(body: Uint8Array, encoding: "br" | "gzip") {
  if (encoding === "gzip") {
    return gzipControlUiAsset(body);
  }
  return Uint8Array.from(
    brotliCompressSync(body, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 7,
        [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength,
      },
    }),
  );
}
