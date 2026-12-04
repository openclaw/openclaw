import { brotliCompressSync, constants } from "node:zlib";
import { gzip } from "libdeflate";
import { isControlUiChatLocalePreloadAsset } from "../../scripts/lib/control-ui-optional-assets.ts";

// Small deferred scripts use identity responses to keep the installed tree below
// the published-updater budget without removing startup or stylesheet sidecars.
export function shouldPrecompressControlUiAsset(file: string, bytes: number, boot: boolean) {
  const asset = file.toLowerCase();
  if (boot || asset.endsWith(".css") || bytes >= 24 * 1024) {
    return true;
  }
  return bytes >= 16 * 1024 && (!asset.endsWith(".js") || isControlUiChatLocalePreloadAsset(file));
}

/**
 * Gzip one Control UI asset the way the build ships it: maximum effort for
 * deferred assets, the smallest encoding for boot assets. Pinned WASM keeps
 * gzip bytes independent of the host zlib and CPU.
 */
export function gzipControlUiAsset(body: Uint8Array, boot: boolean) {
  let compressed = gzip(body, 12);
  if (boot) {
    // Compression levels are not monotonic. Keep the smallest first-load encoding.
    for (const level of [10, 11]) {
      const candidate = gzip(body, level);
      if (candidate.byteLength < compressed.byteLength) {
        compressed = candidate;
      }
    }
  }
  return compressed;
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
  return (source: string) => source.replace(/[\w.-]+/gu, (name) => names.get(name) ?? name);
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
    gzipBytes: Math.min(body.byteLength, gzipControlUiAsset(body, compression.boot).byteLength),
    brotliBytes: Math.min(
      body.byteLength,
      brotliCompressSync(body, {
        params: { [constants.BROTLI_PARAM_QUALITY]: compression.boot ? 11 : 10 },
      }).byteLength,
    ),
  };
}
