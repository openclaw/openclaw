import { gzip } from "libdeflate";

export function gzipControlUiAsset(body: Uint8Array) {
  return gzip(body, 12);
}
