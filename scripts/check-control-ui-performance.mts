#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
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
import {
  compressControlUiAssetOnRequest,
  gzipControlUiAsset,
} from "../ui/config/control-ui-gzip.ts";
import { extractControlUiStartupAssetPaths } from "../ui/config/control-ui-startup-assets.ts";
import { limitsAreAdvisory, reportLimitViolations } from "./lib/check-limits.mts";
import { CONTROL_UI_LOCALE_ENTRIES } from "./lib/control-ui-i18n-config.ts";
import {
  MERMAID_RENDERER_ASSET,
  CONTROL_UI_LOCALE_SHARED,
  controlUiLocaleAssetIdentity,
} from "./lib/control-ui-optional-assets.ts";
import { isRecord } from "./lib/record-shared.mjs";

const KIB = 1024;
const STARTUP_JS_BASELINE_RATCHET_BYTES = 4096;
const BASELINE_UPDATE_COMMAND =
  'node --import ./scripts/tsx.mjs scripts/check-control-ui-performance.mts --update-baseline --reason "<reason>"';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STARTUP_BUDGET_BASELINE_PATH = path.resolve(
  SCRIPT_DIR,
  "../config/control-ui-startup-budget-baseline.json",
);

const CONTROL_UI_STARTUP_JS_GZIP_TOLERANCE_BYTES = 512;
const CONTROL_UI_GZIP_BUILD_VARIANCE_BYTES = 64;
const CONTROL_UI_STARTUP_CSS_GZIP_TARGET_BYTES = 45 * KIB;
const CONTROL_UI_CSS_GZIP_GROWTH_BYTES = 1.5 * KIB;
const MERMAID_RENDERER_GZIP_BYTES = 256 * KIB;
const CONTROL_UI_LOCALE_GZIP_BYTES = 300 * KIB;

const controlUiPerformanceBudgets = {
  // Starting again after Safari keeps a failed app import (#234198): +341 B gzip over main ece2ee56 (head 14,345 B). It's in the page itself because it must run when no other file has loaded. Josh approved the raise (2026-12-27).
  documentGzipBytes: 14_346,
  startupJsRequests: 7,
  chatBootJsRequests: 20,
  newBootJsRequests: 17,
  chatBootCssRequests: 3,
  newBootCssRequests: 3,
  // Sidebar route flags read at render time: +2,177 B gzip (+3,769 B raw), measured on the PR head over base 4885df11; about 1.4 KB is the sidebar code, the rest is how two chat chunks compress.
  // Incremental sidebar row projection: +1,525 B gzip, measured on the PR head over base 31d7e0a8.
  // Side chat pane opens while its fork is created: +839 B gzip, measured on the PR head over base ddedaaa8.
  // Separate start-up records for shared-token tabs (#232991): +177 B gzip, measured on the PR head over main 514b6a24, which had no overage.
  // New Notifications since the last visit: +1,290 B gzip, measured on the PR head over main 017fc930 (head 1,364,713 B), including 172 B for the list of kinds a visit marks seen; the badge must be right on first paint, and the seen-state module loads after boot.
  // Conversation requested before the model list (#222859): +463 B gzip, measured in CI on the PR head over main 8d321f72 (head 1,365,460 B), which left 51 B below the ceiling; raised by the 412 B over, with no added headroom. Vyctor approved the raise (2026-12-28).
  // Queued messages wait for the agent's final answer (#235691): +774 B gzip over main e6926c42 (head 1,365,816 B); raised by 1,000 B until #235692 removes the page's old steering code and lowers this limit again.
  chatBootJsGzipBytes: 1_363_758 + 1_290 + 412 + 1_000,
  // New Notifications since the last visit on the new-session page: +1,017 B gzip, measured in CI on the PR head over main e50fec61 (head 831,690 B); the same badge code as chat boot.
  newBootJsGzipBytes: 831_030 + 1_017,
  startupCssRequests: 1,
  startupJsGzipBytes: 325_131,
  startupCssGzipBytes: 50 * KIB,
  largestJsGzipBytes: 577_243,
  largestCssGzipBytes: 58_315,
  // Vyctor approved the Activity home and person profile (2026-12-11): on main
  // 0bbfa8c51950, measured 355,646 B gzip / 1,815,399 B raw, with no added headroom.
  // New Notifications row dots: +78 B gzip on the PR head over main 044e0190 (head 356,229 B), which left 8 B below the ceiling; raised by the 70 B over.
  // Remote access as a list with details (#234323), approved by Josh Lehman (2026-12-27): +2,510 B gzip, all in that page's own stylesheet, measured on the PR head over main ab5e1c61 (head 358,732 B); raised by the 2,503 B over, with no added headroom.
  totalCssGzipBytes: 355_717 + 2_503,
  totalCssRawBytes: 1_815_399,
} satisfies Record<string, number>;
controlUiPerformanceBudgets.totalCssGzipBytes += 512;
export const CONTROL_UI_PERFORMANCE_BUDGETS = Object.freeze(controlUiPerformanceBudgets);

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
  brotliAssets: ReadonlySet<string> | undefined,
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
  const brotliSidecar = fs.statSync(brotliPath, { throwIfNoEntry: false })?.size;
  const requestBrotli = brotliSidecar === undefined && brotliAssets?.has(file) === true;
  const brotliSize = requestBrotli
    ? compressControlUiAssetOnRequest(body, "br").byteLength
    : brotliSidecar;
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
        requestBrotli,
        eligible:
          requestBrotli || shouldPrecompressControlUiAsset(file, rawBytes, bootAssets.has(file)),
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
  const readRequestAssets = (list: string) =>
    entries.some((entry) => entry.name === list)
      ? new Set(fs.readFileSync(path.join(assetsDir, list), "utf8").split("\n"))
      : undefined;
  const gzipAssets = readRequestAssets("gzip.list");
  const brotliAssets = readRequestAssets("brotli.list");
  const compressionBootAssets = new Set(extractControlUiStartupAssetPaths(html));
  const assets = entries
    .filter((entry) => entry.isFile() && /\.(?:css|js)$/u.test(entry.name))
    .map((entry) =>
      readAssetMetrics(
        assetsDir,
        entry,
        normalize,
        compressionBootAssets,
        gzipAssets,
        brotliAssets,
      ),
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

function collectControlUiPerformanceBudgetChecks(
  metrics: ReturnType<typeof collectControlUiPerformanceMetrics>,
  budgets: Readonly<typeof CONTROL_UI_PERFORMANCE_BUDGETS>,
  startupJsLimit: number,
) {
  const localeGroups = collectControlUiLocaleAssetGroups(metrics.localeCatalogs);
  const startupAssetFiles = new Set(
    [
      ...metrics.startup.assets,
      ...Object.values(metrics.routeBoot ?? {}).flatMap((route) => route.assets),
    ].map((asset) => asset.file),
  );
  const checks: Array<[string, number, number, "count" | "bytes"]> = [
    ["document gzip", metrics.document.gzipBytes, budgets.documentGzipBytes, "bytes"],
    ["startup JS requests", metrics.startup.js.requests, budgets.startupJsRequests, "count"],
    ["startup CSS requests", metrics.startup.css.requests, budgets.startupCssRequests, "count"],
    ["startup JS gzip", metrics.startup.js.gzipBytes, startupJsLimit, "bytes"],
    ["startup CSS gzip", metrics.startup.css.gzipBytes, budgets.startupCssGzipBytes, "bytes"],
    ["largest JS gzip", metrics.largest.js.gzipBytes, budgets.largestJsGzipBytes, "bytes"],
    ["largest CSS gzip", metrics.largest.css.gzipBytes, budgets.largestCssGzipBytes, "bytes"],
    ["total CSS gzip", metrics.total.css.gzipBytes, budgets.totalCssGzipBytes, "bytes"],
    ["total CSS raw", metrics.total.css.rawBytes, budgets.totalCssRawBytes, "bytes"],
    ["isolated Mermaid JS assets", metrics.mermaidRenderer.length, 1, "count"],
    [
      "isolated Mermaid JS gzip",
      summarizeAssets(metrics.mermaidRenderer).gzipBytes,
      MERMAID_RENDERER_GZIP_BYTES,
      "bytes",
    ],
    [
      "startup Mermaid JS assets",
      [...startupAssetFiles].filter((file) => MERMAID_RENDERER_ASSET.test(file)).length,
      0,
      "count",
    ],
    [
      "locale catalog JS assets",
      metrics.localeCatalogs.length,
      // One base and one config-hint asset per locale, plus the shared config-hint keys.
      CONTROL_UI_LOCALE_ENTRIES.length * 2 + 1,
      "count",
    ],
    [
      "locale catalog base JS assets per locale",
      Math.max(0, ...localeGroups.map((group) => group.base.length)),
      1,
      "count",
    ],
    [
      "locale config-hint JS assets per locale",
      Math.max(0, ...localeGroups.map((group) => group.configHints.length)),
      1,
      "count",
    ],
    [
      "startup locale catalog JS assets",
      [...startupAssetFiles].filter((file) => controlUiLocaleAssetIdentity(file) !== null).length,
      0,
      "count",
    ],
  ];
  for (const group of localeGroups) {
    checks.push([
      `${group.locale} locale catalog pair JS gzip`,
      group.gzipBytes,
      CONTROL_UI_LOCALE_GZIP_BYTES,
      "bytes",
    ]);
  }
  if (metrics.routeBoot) {
    for (const route of ["chat", "new"] as const) {
      checks.push(
        [
          `${route} boot JS requests`,
          metrics.routeBoot[route].js.requests,
          budgets[`${route}BootJsRequests`],
          "count",
        ],
        [
          `${route} boot CSS requests`,
          metrics.routeBoot[route].css.requests,
          budgets[`${route}BootCssRequests`],
          "count",
        ],
        [
          `${route} boot JS gzip`,
          metrics.routeBoot[route].js.gzipBytes,
          budgets[`${route}BootJsGzipBytes`],
          "bytes",
        ],
      );
    }
  }
  return checks;
}

type ControlUiPerformanceBudgetViolation = {
  metric: string;
  actual: number;
  limit: number;
  unit: "count" | "bytes";
  overBudgetBase?: { actual: number; cap: number };
};

export function evaluateControlUiPerformanceBudgets(
  metrics: ReturnType<typeof collectControlUiPerformanceMetrics>,
  budgets: Readonly<typeof CONTROL_UI_PERFORMANCE_BUDGETS> = CONTROL_UI_PERFORMANCE_BUDGETS,
  startupBudgetBaseline: Readonly<ControlUiStartupBudgetBaseline> | null = null,
  startupJsTolerance = CONTROL_UI_STARTUP_JS_GZIP_TOLERANCE_BYTES,
  baseMetrics: ReturnType<typeof collectControlUiPerformanceMetrics> | null = null,
): ControlUiPerformanceBudgetViolation[] {
  const baselineBytes = startupBudgetBaseline?.startupJsGzipBytes;
  const { enforcementLimit } = resolveControlUiStartupJsGzipLimits(
    budgets,
    startupBudgetBaseline,
    startupJsTolerance,
  );
  const checks = collectControlUiPerformanceBudgetChecks(metrics, budgets, enforcementLimit);
  const baseChecks = new Map(
    baseMetrics
      ? collectControlUiPerformanceBudgetChecks(baseMetrics, budgets, enforcementLimit).map(
          ([metric, actual]) => [metric, actual],
        )
      : [],
  );
  const violations: ControlUiPerformanceBudgetViolation[] = [];
  for (const [metric, actual, cap, unit] of checks) {
    const baseActual = baseChecks.get(metric);
    const overBudgetBase =
      cap > 0 && baseActual !== undefined && baseActual > cap
        ? { actual: baseActual, cap }
        : undefined;
    const limit = overBudgetBase
      ? overBudgetBase.actual + (unit === "bytes" ? CONTROL_UI_GZIP_BUILD_VARIANCE_BYTES : 0)
      : cap;
    if (actual > limit) {
      violations.push({
        metric,
        actual,
        limit,
        unit,
        ...(overBudgetBase ? { overBudgetBase } : {}),
      });
    }
  }
  if (baseMetrics) {
    const growth = metrics.startup.css.gzipBytes - baseMetrics.startup.css.gzipBytes;
    if (growth >= CONTROL_UI_CSS_GZIP_GROWTH_BYTES) {
      violations.push({
        metric: "startup CSS gzip growth",
        actual: growth,
        limit: CONTROL_UI_CSS_GZIP_GROWTH_BYTES - 1,
        unit: "bytes",
      });
    }
  }
  if (baselineBytes !== undefined && baselineBytes > budgets.startupJsGzipBytes) {
    violations.unshift({
      metric: "startup JS gzip baseline",
      actual: baselineBytes,
      limit: budgets.startupJsGzipBytes,
      unit: "bytes",
    });
  }
  return violations;
}

function resolveControlUiStartupJsGzipLimits(
  budgets: Readonly<typeof CONTROL_UI_PERFORMANCE_BUDGETS>,
  startupBudgetBaseline: Readonly<ControlUiStartupBudgetBaseline> | null,
  startupJsTolerance: number,
) {
  const baselineCap = budgets.startupJsGzipBytes;
  if (!startupBudgetBaseline) {
    return {
      baselineCap,
      growthLimit: baselineCap,
      buildVariance: 0,
      enforcementLimit: baselineCap,
    };
  }
  const growthLimit =
    Math.min(startupBudgetBaseline.startupJsGzipBytes, baselineCap) + startupJsTolerance;
  return {
    baselineCap,
    growthLimit,
    buildVariance: CONTROL_UI_GZIP_BUILD_VARIANCE_BYTES,
    enforcementLimit: growthLimit + CONTROL_UI_GZIP_BUILD_VARIANCE_BYTES,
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

function controlUiPerformanceWarnings(
  metrics: ReturnType<typeof collectControlUiPerformanceMetrics>,
  budgets: Readonly<typeof CONTROL_UI_PERFORMANCE_BUDGETS>,
): string[] {
  const warnings: string[] = [];
  for (const [metric, actual, cap] of [
    ["document gzip", metrics.document.gzipBytes, budgets.documentGzipBytes],
    ["total CSS gzip", metrics.total.css.gzipBytes, budgets.totalCssGzipBytes],
    ["total CSS raw", metrics.total.css.rawBytes, budgets.totalCssRawBytes],
  ] as const) {
    if (actual > cap) {
      warnings.push(`${metric} is ${actual - cap} B over its fixed ceiling (${actual} > ${cap} B)`);
    }
  }
  if (metrics.startup.css.gzipBytes > CONTROL_UI_STARTUP_CSS_GZIP_TARGET_BYTES) {
    warnings.push(
      `startup CSS gzip is above the ${CONTROL_UI_STARTUP_CSS_GZIP_TARGET_BYTES} B advisory target; remaining hard-ceiling headroom: ${budgets.startupCssGzipBytes - metrics.startup.css.gzipBytes} B`,
    );
  }
  const largestCssHeadroom = budgets.largestCssGzipBytes - metrics.largest.css.gzipBytes;
  if (largestCssHeadroom < CONTROL_UI_CSS_GZIP_GROWTH_BYTES) {
    warnings.push(`largest CSS gzip has ${largestCssHeadroom} B of hard-ceiling headroom`);
  }
  return warnings;
}

function formatViolation(violation: ControlUiPerformanceBudgetViolation): string {
  const format = violation.unit === "bytes" ? formatControlUiPerformanceBytes : String;
  const actual = format(violation.actual);
  const limit = format(violation.limit);
  const exactBytes =
    violation.unit === "bytes" && actual === limit
      ? ` (${violation.actual} B vs ${violation.limit} B)`
      : "";
  const base = violation.overBudgetBase;
  const inherited = base
    ? `; base already exceeds the cap (${base.actual} > ${base.cap}); no growth${violation.unit === "bytes" ? ` beyond ${CONTROL_UI_GZIP_BUILD_VARIANCE_BYTES} B build variance` : ""} is allowed`
    : "";
  return `${violation.metric}: ${actual} exceeds ${limit}${exactBytes}${inherited}`;
}

export function formatControlUiPerformanceReport(
  metrics: ReturnType<typeof collectControlUiPerformanceMetrics>,
  budgets: Readonly<typeof CONTROL_UI_PERFORMANCE_BUDGETS> = CONTROL_UI_PERFORMANCE_BUDGETS,
  startupBudgetBaseline: Readonly<ControlUiStartupBudgetBaseline> | null = null,
  startupJsTolerance: number = CONTROL_UI_STARTUP_JS_GZIP_TOLERANCE_BYTES,
  baseMetrics: ReturnType<typeof collectControlUiPerformanceMetrics> | null = null,
): string {
  const startupJsLimits = resolveControlUiStartupJsGzipLimits(
    budgets,
    startupBudgetBaseline,
    startupJsTolerance,
  );
  const violations = evaluateControlUiPerformanceBudgets(
    metrics,
    budgets,
    startupBudgetBaseline,
    startupJsTolerance,
    baseMetrics,
  );
  const lines = [
    "Control UI performance:",
    `  measurement: generated asset hashes normalized for budgets; served sizes use indexed gzip and Brotli sidecars, or request Brotli for assets in brotli.list without a sidecar, with identity fallback; Node ${process.version}`,
    `  document: ${metrics.document.rawBytes} B raw, ${metrics.document.gzipBytes} B gzip (limit: ${budgets.documentGzipBytes} B)`,
    `  startup JS: ${formatAssetSummary(metrics.startup.js)} (limits: ${formatRequestCount(budgets.startupJsRequests)}, ${formatControlUiPerformanceBytes(startupJsLimits.enforcementLimit)} gzip / ${startupJsLimits.enforcementLimit} B)`,
  ];
  if (startupBudgetBaseline) {
    lines.push(
      `  startup JS gzip vs baseline: ${metrics.startup.js.gzipBytes} B (baseline ${startupBudgetBaseline.startupJsGzipBytes} B + growth allowance ${startupJsTolerance} B = growth limit ${startupJsLimits.growthLimit} B; build-variance allowance ${startupJsLimits.buildVariance} B; enforcement limit ${startupJsLimits.enforcementLimit} B; max committed baseline ${startupJsLimits.baselineCap} B)`,
    );
  }
  lines.push(
    `  startup CSS: ${formatAssetSummary(metrics.startup.css)} (limits: ${formatRequestCount(budgets.startupCssRequests)}, advisory target ${CONTROL_UI_STARTUP_CSS_GZIP_TARGET_BYTES} B, hard ceiling ${budgets.startupCssGzipBytes} B; headroom ${budgets.startupCssGzipBytes - metrics.startup.css.gzipBytes} B)`,
    `  largest ordinary JS: ${metrics.largest.js.file}, ${formatControlUiPerformanceBytes(metrics.largest.js.gzipBytes)} gzip (limit: ${formatControlUiPerformanceBytes(budgets.largestJsGzipBytes)})`,
    `  largest CSS: ${metrics.largest.css.file}, ${metrics.largest.css.gzipBytes} B gzip (hard ceiling ${budgets.largestCssGzipBytes} B; headroom ${budgets.largestCssGzipBytes - metrics.largest.css.gzipBytes} B)`,
    `  all JS: ${formatAssetSummary(metrics.total.js)}`,
    `  all CSS: ${formatAssetSummary(metrics.total.css)} (fixed ceilings: ${budgets.totalCssGzipBytes} B gzip, ${budgets.totalCssRawBytes} B raw)`,
  );
  if (metrics.routeBoot) {
    lines.push(
      "  route boot accounting: initial-entry assets plus measured immediate dynamic imports; existing initial-entry limits unchanged",
    );
    for (const route of ["chat", "new"] as const) {
      const boot = metrics.routeBoot[route];
      lines.push(
        `  ${route} boot JS: ${formatAssetSummary(boot.js)} (${boot.js.gzipBytes - metrics.startup.js.gzipBytes} B beyond initial-entry JS; limits: ${formatRequestCount(budgets[`${route}BootJsRequests`])}, ${budgets[`${route}BootJsGzipBytes`]} B gzip)`,
        `  ${route} boot CSS: ${formatAssetSummary(boot.css)} (${boot.css.requests - metrics.startup.css.requests} beyond initial-entry CSS; limit: ${formatRequestCount(budgets[`${route}BootCssRequests`])})`,
      );
      if (baseMetrics) {
        const baseBoot = baseMetrics.routeBoot?.[route];
        if (baseBoot) {
          for (const type of ["js", "css"] as const) {
            const growth = boot[type].gzipBytes - baseBoot[type].gzipBytes;
            lines.push(
              `  ${route} boot ${type.toUpperCase()} gzip vs base: ${baseBoot[type].gzipBytes} B -> ${boot[type].gzipBytes} B (${growth >= 0 ? "+" : ""}${growth} B); requests ${baseBoot[type].requests} -> ${boot[type].requests}`,
            );
          }
        } else {
          lines.push(`  ${route} boot vs base: unavailable (base has no route preload templates)`);
        }
      }
    }
  } else {
    lines.push("  route boot accounting: unavailable (build has no route preload templates)");
  }
  if (baseMetrics) {
    const startupGrowth = metrics.startup.js.gzipBytes - baseMetrics.startup.js.gzipBytes;
    lines.push(
      `  startup JS gzip vs base: ${baseMetrics.startup.js.gzipBytes} B -> ${metrics.startup.js.gzipBytes} B (${startupGrowth >= 0 ? "+" : ""}${startupGrowth} B); requests ${baseMetrics.startup.js.requests} -> ${metrics.startup.js.requests}`,
    );
    const cssGrowth = metrics.startup.css.gzipBytes - baseMetrics.startup.css.gzipBytes;
    lines.push(
      `  startup CSS gzip vs base: ${baseMetrics.startup.css.gzipBytes} B -> ${metrics.startup.css.gzipBytes} B (${cssGrowth >= 0 ? "+" : ""}${cssGrowth} B; growth up to ${CONTROL_UI_CSS_GZIP_GROWTH_BYTES - 1} B allowed)`,
    );
    for (const [metric, bytes, baseBytes, cap] of [
      [
        "gzip",
        metrics.total.css.gzipBytes,
        baseMetrics.total.css.gzipBytes,
        budgets.totalCssGzipBytes,
      ],
      ["raw", metrics.total.css.rawBytes, baseMetrics.total.css.rawBytes, budgets.totalCssRawBytes],
    ] as const) {
      const growth = bytes - baseBytes;
      lines.push(
        `  total CSS ${metric} vs base: ${baseBytes} B -> ${bytes} B (${growth >= 0 ? "+" : ""}${growth} B; fixed ceiling ${cap} B)`,
      );
    }
  }
  for (const warning of controlUiPerformanceWarnings(metrics, budgets)) {
    lines.push(`  warning: ${warning}`);
  }
  if (metrics.mermaidRenderer.length > 0) {
    lines.push(
      `  isolated Mermaid JS: ${formatAssetSummary(summarizeAssets(metrics.mermaidRenderer))} (limits: 1 deferred asset, ${formatControlUiPerformanceBytes(MERMAID_RENDERER_GZIP_BYTES)} gzip; forbidden at startup)`,
    );
  }
  if (metrics.localeCatalogs.length > 0) {
    const localeGroups = collectControlUiLocaleAssetGroups(metrics.localeCatalogs);
    const largestLocalePair = localeGroups.toSorted(
      (left, right) => right.gzipBytes - left.gzipBytes || left.locale.localeCompare(right.locale),
    )[0]!;
    lines.push(
      `  locale catalog JS: ${formatAssetSummary(summarizeAssets(metrics.localeCatalogs))} (largest pair: ${largestLocalePair.locale}, ${formatControlUiPerformanceBytes(largestLocalePair.gzipBytes)} gzip; limits: 1 base + 1 config-hint asset per locale plus shared config-hint keys, ${formatControlUiPerformanceBytes(CONTROL_UI_LOCALE_GZIP_BYTES)} combined; forbidden at startup)`,
    );
    for (const group of localeGroups.toSorted((left, right) =>
      left.locale.localeCompare(right.locale),
    )) {
      const baseBytes = summarizeAssets(group.base).gzipBytes;
      const pairBytes = group.gzipBytes;
      const configHintBytes = pairBytes - baseBytes;
      lines.push(
        `    ${group.locale}: ${pairBytes} B gzip (base ${baseBytes} B + config hints ${configHintBytes} B; cap ${CONTROL_UI_LOCALE_GZIP_BYTES} B; headroom ${CONTROL_UI_LOCALE_GZIP_BYTES - pairBytes} B)`,
      );
    }
  }
  if (
    startupBudgetBaseline &&
    metrics.startup.js.gzipBytes + STARTUP_JS_BASELINE_RATCHET_BYTES <
      startupBudgetBaseline.startupJsGzipBytes
  ) {
    lines.push(
      `  hint: startup JS gzip is more than ${STARTUP_JS_BASELINE_RATCHET_BYTES} B below the ${startupBudgetBaseline.startupJsGzipBytes} B baseline; lower it with ${BASELINE_UPDATE_COMMAND}`,
    );
  }
  if (violations.length > 0) {
    lines.push(
      "  violations:",
      ...violations.map((violation) => `    - ${formatViolation(violation)}`),
    );
  }
  return lines.join("\n");
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function readControlUiStartupBudgetBaseline(baselinePath: string): ControlUiStartupBudgetBaseline {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    const record: Record<string, unknown> = isRecord(parsed) ? parsed : {};
    const { startupJsGzipBytes, reason, updatedAt } = record;
    if (
      typeof startupJsGzipBytes !== "number" ||
      !Number.isSafeInteger(startupJsGzipBytes) ||
      startupJsGzipBytes < 0 ||
      typeof reason !== "string" ||
      reason.trim().length === 0 ||
      typeof updatedAt !== "string" ||
      !isIsoDate(updatedAt)
    ) {
      throw new Error(
        "expected non-negative integer startupJsGzipBytes, non-empty reason, and YYYY-MM-DD updatedAt",
      );
    }
    return { startupJsGzipBytes, reason, updatedAt };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot read Control UI startup budget baseline ${baselinePath}: ${detail}. Regenerate it with ${BASELINE_UPDATE_COMMAND}.`,
      { cause: error },
    );
  }
}

function writeControlUiStartupBudgetBaseline(
  baselinePath: string,
  startupJsGzipBytes: number,
  reason: string,
) {
  if (startupJsGzipBytes > CONTROL_UI_PERFORMANCE_BUDGETS.startupJsGzipBytes) {
    throw new Error("startup JS gzip baseline exceeds the committed-baseline cap");
  }
  const baseline = {
    startupJsGzipBytes,
    reason,
    updatedAt: new Date().toISOString().slice(0, 10),
  };
  fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  return baseline;
}

type ControlUiStartupBudgetBaseline = ReturnType<typeof writeControlUiStartupBudgetBaseline>;

function validateExplicitStartupJsBytes(
  startupJsBytes: number,
  currentBaseline: ControlUiStartupBudgetBaseline,
): void {
  const delta = Math.abs(startupJsBytes - currentBaseline.startupJsGzipBytes);
  if (delta > STARTUP_JS_BASELINE_RATCHET_BYTES) {
    throw new Error(
      `startup JS gzip baseline update: ${startupJsBytes} B differs from current baseline ${currentBaseline.startupJsGzipBytes} B by ${delta} B, exceeding the ${STARTUP_JS_BASELINE_RATCHET_BYTES} B ratchet`,
    );
  }
}

function runControlUiPerformanceCheck(
  distDir: string,
  budgets: Readonly<typeof CONTROL_UI_PERFORMANCE_BUDGETS> = CONTROL_UI_PERFORMANCE_BUDGETS,
  baselinePath = DEFAULT_STARTUP_BUDGET_BASELINE_PATH,
  baseDistDir?: string,
) {
  const startupBudgetBaseline = readControlUiStartupBudgetBaseline(baselinePath);
  const metrics = collectControlUiPerformanceMetrics(distDir);
  const baseMetrics = baseDistDir ? collectControlUiPerformanceMetrics(baseDistDir) : null;
  const violations = evaluateControlUiPerformanceBudgets(
    metrics,
    budgets,
    startupBudgetBaseline,
    undefined,
    baseMetrics,
  );
  const report = formatControlUiPerformanceReport(
    metrics,
    budgets,
    startupBudgetBaseline,
    undefined,
    baseMetrics,
  );
  return {
    metrics,
    baseMetrics,
    budgets,
    startupBudgetBaseline,
    startupJsTolerance: CONTROL_UI_STARTUP_JS_GZIP_TOLERANCE_BYTES,
    startupJsBuildVariance: CONTROL_UI_GZIP_BUILD_VARIANCE_BYTES,
    violations,
    warnings: controlUiPerformanceWarnings(metrics, budgets),
    report,
  };
}

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  let json = false;
  let reportOnly = false;
  let moduleAttribution = false;
  let distDir: string | undefined;
  let baseDistDir: string | undefined;
  let updateBaseline = false;
  let reason: string | undefined;
  let startupJsBytes: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--report-only") {
      reportOnly = true;
    } else if (arg === "--module-attribution") {
      moduleAttribution = true;
    } else if (arg === "--base-dist" || arg === "--dist") {
      const value = argv[++index];
      if (!value || value.startsWith("--")) {
        throw new Error(`${arg} requires a directory`);
      }
      if (arg === "--dist") {
        distDir = path.resolve(value);
      } else {
        baseDistDir = path.resolve(value);
      }
    } else if (arg === "--update-baseline") {
      updateBaseline = true;
    } else if (arg === "--reason") {
      reason = argv[index + 1];
      if (!reason || reason.trim().length === 0 || reason.startsWith("--")) {
        throw new Error("--reason requires a non-empty value");
      }
      index += 1;
    } else if (arg === "--startup-js-bytes") {
      const value = argv[index + 1];
      if (!value || !/^[1-9]\d*$/u.test(value)) {
        throw new Error("--startup-js-bytes requires a positive integer");
      }
      startupJsBytes = Number(value);
      if (!Number.isSafeInteger(startupJsBytes)) {
        throw new Error("--startup-js-bytes requires a positive integer");
      }
      index += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (reason !== undefined && !updateBaseline) {
    throw new Error("--reason requires --update-baseline");
  }
  if (startupJsBytes !== undefined && !updateBaseline) {
    throw new Error("--startup-js-bytes requires --update-baseline");
  }
  if (json && updateBaseline) {
    throw new Error("--json cannot be combined with --update-baseline");
  }
  if (moduleAttribution && updateBaseline) {
    throw new Error("--module-attribution cannot be combined with --update-baseline");
  }
  if (updateBaseline && (reportOnly || baseDistDir || distDir)) {
    throw new Error(
      "--report-only, --base-dist and --dist cannot be combined with --update-baseline",
    );
  }
  distDir ??= path.resolve(SCRIPT_DIR, "../dist/control-ui");
  if (updateBaseline) {
    if (startupJsBytes !== undefined) {
      const currentBaseline = readControlUiStartupBudgetBaseline(
        DEFAULT_STARTUP_BUDGET_BASELINE_PATH,
      );
      validateExplicitStartupJsBytes(startupJsBytes, currentBaseline);
    }
    const nextStartupJsBytes =
      startupJsBytes ?? collectControlUiPerformanceMetrics(distDir).startup.js.gzipBytes;
    const baseline = writeControlUiStartupBudgetBaseline(
      DEFAULT_STARTUP_BUDGET_BASELINE_PATH,
      nextStartupJsBytes,
      reason ?? "manual baseline update",
    );
    process.stdout.write(
      `Updated config/control-ui-startup-budget-baseline.json to ${baseline.startupJsGzipBytes} B (${baseline.reason}).\n`,
    );
    return;
  }
  const result = runControlUiPerformanceCheck(distDir, undefined, undefined, baseDistDir);
  let attribution;
  if (moduleAttribution) {
    const { collectControlUiModuleAttribution, formatControlUiModuleAttribution } =
      await import("./lib/control-ui-module-attribution.mts");
    attribution = collectControlUiModuleAttribution(distDir, {
      startup: result.metrics.startup,
      ...result.metrics.routeBoot,
    });
    result.report += `\n${formatControlUiModuleAttribution(attribution)}`;
  }
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ...result, ...(attribution ? { moduleAttribution: attribution } : {}) }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(`${result.report}\n`);
  }
  if (limitsAreAdvisory()) {
    reportLimitViolations(
      result.warnings.map((message) => ({
        file: "scripts/check-control-ui-performance.mts",
        title: "Control UI performance warning",
        message,
      })),
    );
  }
  if (!reportOnly) {
    const metricFiles: Record<string, string> = {
      "startup JS gzip baseline": "config/control-ui-startup-budget-baseline.json",
    };
    reportLimitViolations(
      result.violations.map((violation) => ({
        file: metricFiles[violation.metric] ?? "scripts/check-control-ui-performance.mts",
        title: "Control UI asset budget",
        message: formatViolation(violation),
      })),
    );
    if (result.violations.length > 0) {
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
