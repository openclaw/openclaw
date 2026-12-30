import { inspectBase64 } from "@openclaw/media-core/base64";
import { hasHttpUrlPrefix, isHttpUrl } from "@openclaw/net-policy/url-protocol";

export function isHostedVideoUrl(value: string): boolean {
  return hasHttpUrlPrefix(value) && isHttpUrl(value);
}

export function decodeInlineVideoUrl(value: string, maxBytes: number) {
  const header = /^data:(video\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,/iu.exec(value);
  if (!header?.[1]) {
    return undefined;
  }
  const data = inspectBase64(value.slice(header[0].length), "canonical");
  if (!data?.canonicalPadBits || !data.decodedBytes || data.decodedBytes > maxBytes) {
    return undefined;
  }
  return { buffer: Buffer.from(data.base64, "base64"), mimeType: header[1].toLowerCase() };
}

export function canShareVideoUrl(value: string): boolean {
  const url = URL.parse(value);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    return false;
  }
  return !Array.from(url.searchParams.keys()).some((name) =>
    /^(?:key|(?:x[-_](?:goog[-_])?)?api[-_]?key|(?:access|auth)[-_]?token|authorization)$/iu.test(
      name,
    ),
  );
}
