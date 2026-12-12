import { brotliCompressSync, constants } from "node:zlib";
import { gzip } from "libdeflate";
import { isControlUiChatLocalePreloadAsset } from "./control-ui-locales.ts";

// Bound installed sidecar bytes without changing the existing startup asset floor.
export function shouldPrecompressControlUiAsset(file: string, bytes: number, boot: boolean) {
  const asset = file.toLowerCase();
  if (boot || asset.endsWith(".css")) {
    return true;
  }
  if (
    !asset.endsWith(".js") ||
    asset === "sw.js" ||
    asset.startsWith("assets/plugins/") ||
    isControlUiChatLocalePreloadAsset(file)
  ) {
    return bytes >= 16 * 1024;
  }
  return bytes >= 128 * 1024;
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
    gzipBytes: Math.min(body.byteLength, gzip(body, 12).byteLength),
    brotliBytes: Math.min(
      body.byteLength,
      brotliCompressSync(body, {
        params: { [constants.BROTLI_PARAM_QUALITY]: compression.boot ? 11 : 10 },
      }).byteLength,
    ),
  };
}
