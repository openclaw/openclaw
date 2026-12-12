import { inspectBase64, type Base64Facts } from "@openclaw/media-core/base64";
import { detectMimeWithSniff } from "@openclaw/media-core/mime";

const BASE64_SNIFF_PREFIX_CHARS = 256;

type SniffHints = Pick<
  Parameters<typeof detectMimeWithSniff>[0],
  "headerMime" | "filePath" | "additionalMimeHints"
>;

/** Validates the whole payload unless facts are prepared; only MIME decoding is prefix-bounded. */
export async function sniffMimeFromBase64(
  base64: string | (Base64Facts & { buffer?: Buffer }),
  hints: SniffHints = {},
): Promise<string | undefined> {
  return (await sniffMimeDetailsFromBase64(base64, hints))?.mime;
}

/** Like sniffMimeFromBase64, and also reports the type the bytes alone show. */
export async function sniffMimeDetailsFromBase64(
  base64: string | (Base64Facts & { buffer?: Buffer }),
  hints: SniffHints = {},
): Promise<{ mime?: string; sniffed?: string } | undefined> {
  const facts = typeof base64 === "string" ? inspectBase64(base64, "canonical") : base64;
  if (!facts?.canonicalPadBits) {
    return undefined;
  }

  const take = Math.min(BASE64_SNIFF_PREFIX_CHARS, facts.base64.length);
  const sliceLength = take - (take % 4);
  // Keep the existing minimum so short magic-byte prefixes are not treated as complete media.
  const decoded = typeof base64 === "string" ? undefined : base64.buffer;
  const head =
    sliceLength < 8
      ? undefined
      : (decoded?.subarray(0, (sliceLength / 4) * 3) ??
        Buffer.from(facts.base64.slice(0, sliceLength), "base64"));
  return await detectMimeWithSniff({ ...hints, buffer: head });
}
