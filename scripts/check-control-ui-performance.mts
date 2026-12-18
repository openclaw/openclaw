#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { tokenizer, tokTypes } from "acorn";
import {
  CONTROL_UI_ROUTE_PRELOAD_ATTRIBUTE,
  selectControlUiRoutePreloads,
} from "../src/gateway/control-ui-route-preloads.ts";
import {
  createControlUiBudgetNormalizer,
  measureControlUiBudgetAsset,
  shouldPrecompressControlUiAsset,
} from "../ui/config/control-ui-asset-compression.ts";
import { gzipControlUiAsset } from "../ui/config/control-ui-gzip.ts";
import { extractControlUiStartupAssetPaths } from "../ui/config/control-ui-startup-assets.ts";
import {
  MERMAID_RENDERER_ASSET,
  CONTROL_UI_LOCALE_SHARED,
  controlUiLocaleAssetIdentity,
} from "./lib/control-ui-optional-assets.ts";

const KIB = 1024;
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

function normalizePluginDistributions(source: string) {
  if (source.search(pluginDistribution) < 0) {
    return source;
  }
  const tokens = tokenizer(source, { ecmaVersion: "latest", sourceType: "module" });
  let token = tokens.getToken();
  return source.replace(
    pluginDistribution,
    (
      record,
      metadata: string,
      id: string,
      revision: string | undefined,
      assets: string,
      offset: number,
    ) => {
      while (token.start < offset) {
        token = tokens.getToken();
      }
      if (token.start !== offset || token.type !== tokTypes.braceL) {
        return record;
      }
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
    },
  );
}

function readAssetMetrics(
  assetsDir: string,
  entry: fs.Dirent,
  normalize: (source: string) => string,
  bootAssets: ReadonlySet<string>,
  gzipAssets: ReadonlySet<string> | undefined,
) {
  const file = `assets/${entry.name}`;
  const sourcePath = path.join(assetsDir, entry.name);
  const gzipPath = `${sourcePath}.gz`;
  const brotliPath = `${sourcePath}.br`;
  const body = fs.readFileSync(sourcePath);
  const rawBytes = body.byteLength;
  const type = entry.name.endsWith(".js") ? "js" : "css";
  const indexedGzip = gzipAssets?.has(file);
  const gzipSize =
    indexedGzip !== undefined
      ? indexedGzip
        ? gzipControlUiAsset(body).byteLength
        : undefined
      : fs.statSync(gzipPath, { throwIfNoEntry: false })?.size;
  const brotliSize = fs.statSync(brotliPath, { throwIfNoEntry: false })?.size;
  const servedGzipBytes = gzipSize ?? rawBytes;
  const servedBrotliBytes = brotliSize ?? rawBytes;
  return {
    file,
    type,
    rawBytes,
    servedGzipBytes,
    servedBrotliBytes,
    ...measureControlUiBudgetAsset(
      body.toString("utf8"),
      type === "js" ? (source) => normalize(normalizePluginDistributions(source)) : normalize,
      { gzipBytes: servedGzipBytes, brotliBytes: servedBrotliBytes },
      {
        indexedGzip,
        eligible: shouldPrecompressControlUiAsset(file, rawBytes, bootAssets.has(file)),
        boot: bootAssets.has(file),
      },
    ),
  };
}

function summarizeAssets(assets: Array<ReturnType<typeof readAssetMetrics>>) {
  return assets.reduce(
    (summary, asset) => ({
      requests: summary.requests + 1,
      rawBytes: summary.rawBytes + asset.rawBytes,
      gzipBytes: summary.gzipBytes + asset.gzipBytes,
      brotliBytes: summary.brotliBytes + asset.brotliBytes,
      servedGzipBytes: summary.servedGzipBytes + asset.servedGzipBytes,
      servedBrotliBytes: summary.servedBrotliBytes + asset.servedBrotliBytes,
    }),
    {
      requests: 0,
      rawBytes: 0,
      gzipBytes: 0,
      brotliBytes: 0,
      servedGzipBytes: 0,
      servedBrotliBytes: 0,
    },
  );
}

function largestAsset(assets: Array<ReturnType<typeof readAssetMetrics>>) {
  return assets.toSorted(
    (left, right) => right.gzipBytes - left.gzipBytes || left.file.localeCompare(right.file),
  )[0]!;
}

function collectControlUiLocaleAssetGroups(assets: Array<ReturnType<typeof readAssetMetrics>>) {
  const groups = new Map<
    string,
    {
      locale: string;
      base: Array<ReturnType<typeof readAssetMetrics>>;
      configHints: Array<ReturnType<typeof readAssetMetrics>>;
    }
  >();
  for (const asset of assets) {
    const identity = controlUiLocaleAssetIdentity(asset.file);
    if (!identity) {
      continue;
    }
    const group = groups.get(identity.locale) ?? {
      locale: identity.locale,
      base: [],
      configHints: [],
    };
    group[identity.kind].push(asset);
    groups.set(identity.locale, group);
  }
  const shared = groups.get(CONTROL_UI_LOCALE_SHARED)?.configHints ?? [];
  groups.delete(CONTROL_UI_LOCALE_SHARED);
  return [...groups.values()].map((group) => {
    const download = [...group.base, ...group.configHints, ...shared];
    return Object.assign(group, { gzipBytes: summarizeAssets(download).gzipBytes });
  });
}

export function collectControlUiPerformanceMetrics(distDir: string) {
  const assetsDir = path.join(distDir, "assets");
  const html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  const entries = fs.readdirSync(assetsDir, { withFileTypes: true });
  const normalize = createControlUiBudgetNormalizer(
    entries.filter((entry) => entry.isFile()).map((entry) => entry.name),
  );
  const gzipAssets = entries.some((entry) => entry.name === "gzip.list")
    ? new Set(fs.readFileSync(path.join(assetsDir, "gzip.list"), "utf8").split("\n"))
    : undefined;
  const compressionBootAssets = new Set(extractControlUiStartupAssetPaths(html));
  const assets = entries
    .filter((entry) => entry.isFile() && /\.(?:css|js)$/u.test(entry.name))
    .map((entry) =>
      readAssetMetrics(assetsDir, entry, normalize, compressionBootAssets, gzipAssets),
    );
  const assetsByFile = new Map(assets.map((asset) => [asset.file, asset]));
  const collectBootAssets = (document: string) => {
    const bootAssets = extractControlUiStartupAssetPaths(document).map((file) => {
      const asset = assetsByFile.get(file);
      if (!asset) {
        throw new Error(`Control UI performance check cannot find startup asset ${file}`);
      }
      return asset;
    });
    return {
      js: summarizeAssets(bootAssets.filter((asset) => asset.type === "js")),
      css: summarizeAssets(bootAssets.filter((asset) => asset.type === "css")),
      assets: bootAssets,
    };
  };
  const startup = collectBootAssets(selectControlUiRoutePreloads(html, null));
  const routeBoot = html.includes(CONTROL_UI_ROUTE_PRELOAD_ATTRIBUTE)
    ? {
        chat: collectBootAssets(selectControlUiRoutePreloads(html, "chat")),
        new: collectBootAssets(selectControlUiRoutePreloads(html, "new")),
      }
    : null;
  const jsAssets = assets.filter((asset) => asset.type === "js");
  const mermaidRenderer = jsAssets.filter((asset) => MERMAID_RENDERER_ASSET.test(asset.file));
  const localeCatalogs = jsAssets.filter(
    (asset) => controlUiLocaleAssetIdentity(asset.file) !== null,
  );
  const ordinaryJsAssets = jsAssets.filter(
    (asset) =>
      !MERMAID_RENDERER_ASSET.test(asset.file) && controlUiLocaleAssetIdentity(asset.file) === null,
  );
  const cssAssets = assets.filter((asset) => asset.type === "css");
  if (ordinaryJsAssets.length === 0 || cssAssets.length === 0 || startup.assets.length === 0) {
    throw new Error("Control UI performance check found an incomplete production bundle");
  }
  return {
    schemaVersion: 2 as const,
    document: { rawBytes: Buffer.byteLength(html), gzipBytes: gzipSync(html).byteLength },
    startup,
    routeBoot,
    total: {
      js: summarizeAssets(jsAssets),
      css: summarizeAssets(cssAssets),
    },
    largest: {
      js: largestAsset(ordinaryJsAssets),
      css: largestAsset(cssAssets),
    },
    mermaidRenderer,
    localeCatalogs,
  };
}

function formatControlUiPerformanceBytes(bytes: number): string {
  return bytes < KIB ? `${bytes} B` : `${(bytes / KIB).toFixed(1)} KiB`;
}

function formatRequestCount(count: number): string {
  return `${count} ${count === 1 ? "request" : "requests"}`;
}

function formatAssetSummary(summary: ReturnType<typeof summarizeAssets>): string {
  return `${formatRequestCount(summary.requests)}, ${formatControlUiPerformanceBytes(summary.gzipBytes)} gzip (${summary.gzipBytes} B), ${formatControlUiPerformanceBytes(summary.brotliBytes)} br normalized; served ${summary.servedGzipBytes} B gzip, ${summary.servedBrotliBytes} B br, ${summary.rawBytes} B raw`;
}

type Metrics = ReturnType<typeof collectControlUiPerformanceMetrics>;

export function checkControlUiStartupAssets(metrics: Metrics) {
  for (const boot of [metrics.startup, ...Object.values(metrics.routeBoot ?? {})]) {
    for (const { file } of boot.assets) {
      if (MERMAID_RENDERER_ASSET.test(file) || controlUiLocaleAssetIdentity(file) !== null) {
        throw new Error(`Optional asset loaded at startup: ${file}`);
      }
    }
  }
}

export function formatControlUiPerformanceReport(metrics: Metrics): string {
  const lines = [
    "Control UI performance:",
    `  document: ${metrics.document.rawBytes} B raw, ${metrics.document.gzipBytes} B gzip`,
  ];
  for (const [label, assets] of Object.entries({ startup: metrics.startup, all: metrics.total })) {
    lines.push(
      `  ${label} JS: ${formatAssetSummary(assets.js)}`,
      `  ${label} CSS: ${formatAssetSummary(assets.css)}`,
    );
  }
  for (const [route, boot] of Object.entries(metrics.routeBoot ?? {})) {
    lines.push(
      `  ${route} boot JS: ${formatAssetSummary(boot.js)} (${boot.js.gzipBytes - metrics.startup.js.gzipBytes} B beyond initial-entry JS)`,
      `  ${route} boot CSS: ${formatAssetSummary(boot.css)} (${boot.css.requests - metrics.startup.css.requests} beyond initial-entry CSS)`,
    );
  }
  if (metrics.mermaidRenderer.length) {
    lines.push(
      `  isolated Mermaid JS: ${formatAssetSummary(summarizeAssets(metrics.mermaidRenderer))}`,
    );
  }
  for (const group of collectControlUiLocaleAssetGroups(metrics.localeCatalogs)) {
    lines.push(`  ${group.locale}: ${group.gzipBytes} B gzip`);
  }
  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      dist: { type: "string", default: "dist/control-ui" },
      json: { type: "boolean" },
      "module-attribution": { type: "boolean" },
      "report-only": { type: "boolean" },
    },
  });
  const metrics = collectControlUiPerformanceMetrics(path.resolve(values.dist));
  if (!values["report-only"]) {
    checkControlUiStartupAssets(metrics);
  }
  let report = formatControlUiPerformanceReport(metrics);
  let moduleAttribution;
  if (values["module-attribution"]) {
    const { collectControlUiModuleAttribution, formatControlUiModuleAttribution } =
      await import("./lib/control-ui-module-attribution.mts");
    moduleAttribution = collectControlUiModuleAttribution(path.resolve(values.dist), {
      startup: metrics.startup,
      ...metrics.routeBoot,
    });
    report += `\n${formatControlUiModuleAttribution(moduleAttribution)}`;
  }
  console.log(
    values.json ? JSON.stringify({ metrics, report, moduleAttribution }, null, 2) : report,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
