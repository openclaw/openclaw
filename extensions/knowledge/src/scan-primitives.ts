// Dependency-free scan primitives shared by vault scanning and file publication.
import { createHash } from "node:crypto";

/** Runaway guard, not a size budget: a partition this large is a pathological
 * tree (e.g. a misplaced checkout), not ordinary growth. */
export const MAX_ENTRIES = 100_000;
/** Hex SHA-256 of a string. */
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");

/** Digest of complete bounded passage text under the retained transcript's newline and BOM rules. */
export function boundedPassageDigest(
  text: string,
  maxBytes: number,
  truncated = false,
): string | undefined {
  if (!text || truncated || text.includes("\0") || Buffer.byteLength(text) > maxBytes) {
    return undefined;
  }
  return digest(text.replace(/^\uFEFF+/u, "").replaceAll("\r\n", "\n"));
}
