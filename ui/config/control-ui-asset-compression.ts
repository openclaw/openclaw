import { brotliCompressSync, constants } from "node:zlib";
import { gzip } from "libdeflate";
import { isControlUiChatLocalePreloadAsset } from "./control-ui-chat-locale-preloads.ts";

// Small deferred scripts use identity responses to keep the installed tree below
// the published-updater budget without removing startup or stylesheet sidecars.
export function shouldPrecompressControlUiAsset(file: string, bytes: number, boot: boolean) {
  const asset = file.toLowerCase();
  if (boot || asset.endsWith(".css")) {
    return true;
  }
  if (!asset.endsWith(".js")) {
    return bytes >= 18 * 1024;
  }
  if (asset === "sw.js" || asset.startsWith("assets/plugins/")) {
    return bytes >= 24 * 1024;
  }
  return bytes >= (isControlUiChatLocalePreloadAsset(file) ? 16 : 128) * 1024;
}

/** Keep asset identities, but remove generated hashes from budget compression. */
export function createControlUiBudgetNormalizer(assetNames: Iterable<string>) {
  const names = new Map<string, string>();
  for (const name of assetNames) {
    const normalized = name.replace(/-[\w-]{8}(\.[\w]+(?:\.map)?)$/u, "-00000000$1");
    if (normalized !== name) {
      names.set(name, normalized);
    }
  }
  return (source: string) => {
    const revisions = new Set<string>();
    for (const match of source.matchAll(
      /["'`](?:\/(?:[^/"'`?#]+\/)*assets\/)?plugins\/[\w.%~-]+\/([a-f0-9]{64})\//gu,
    )) {
      revisions.add(match[1]!);
    }
    return source.replace(/[\w.-]+/gu, (name) =>
      revisions.has(name) ? "0".repeat(64) : (names.get(name) ?? name),
    );
  };
}

export function measureControlUiBudgetAsset(
  source: string,
  normalize: (source: string) => string,
  served: { gzipBytes: number; brotliBytes: number },
  compression: { eligible: boolean; boot: boolean },
) {
  const normalized = normalize(source);
  // Unchanged input already has the canonical build's compressed bytes.
  if (normalized === source) {
    return { gzipBytes: served.gzipBytes, brotliBytes: served.brotliBytes };
  }
  const body = Buffer.from(normalized);
  if (!compression.eligible) {
    return { gzipBytes: body.byteLength, brotliBytes: body.byteLength };
  }
  return {
    gzipBytes: Math.min(body.byteLength, gzip(body, 12).byteLength),
    brotliBytes: Math.min(
      body.byteLength,
      brotliCompressSync(body, {
        params: { [constants.BROTLI_PARAM_QUALITY]: compression.boot ? 11 : 10 },
      }).byteLength,
    ),
  };
}
