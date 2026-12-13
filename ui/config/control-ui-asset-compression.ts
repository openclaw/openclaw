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

const literal = /["'`][^"'`{}]+["'`]/u.source;
const assetValue = String.raw`(?:${literal}|new URL\(${literal},import\.meta\.url\)\.href)`;
const pluginDistribution = new RegExp(
  /(\{pluginId:["'`]([^"'`]+)["'`],(?:revision:["'`]([a-f0-9]{64})["'`],bundledDistribution:\{[^{}]*\},)?entry:)/u
    .source +
    String.raw`(${assetValue},styles:\[(?:${assetValue}(?:,${assetValue})*)?\])(?=,(?:imports|settingsViews):)`,
  "gu",
);
const pluginAsset =
  /(["'`](?:(?:(?:https?:)?\/\/[^/"'`?#]+)?\/(?:[^/"'`?#]+\/)*assets\/)?plugins\/([\w.%~-]+)\/)([a-f0-9]{64})(?=\/[\w./-]+\.(?:m?js|css)["'`])/gu;
const normalizedRevision = "0".repeat(64);

function normalizePluginDistribution(
  record: string,
  metadata: string,
  id: string,
  revision: string | undefined,
  assets: string,
) {
  const encodedId = encodeURIComponent(id);
  const urls = assets.replace(
    pluginAsset,
    (url, prefix: string, pluginId: string, digest: string) =>
      pluginId === encodedId && (!revision || revision === digest)
        ? prefix + normalizedRevision
        : url,
  );
  if (urls === assets) {
    return record;
  }
  return metadata.replace(/(?<=revision:["'`])[a-f0-9]{64}/u, normalizedRevision) + urls;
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
  return (source: string) =>
    source
      .replace(pluginDistribution, normalizePluginDistribution)
      .replace(/[\w.-]+/gu, (name) => names.get(name) ?? name);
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
