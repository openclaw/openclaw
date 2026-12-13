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
import { extractControlUiStartupAssetPaths } from "../ui/config/control-ui-startup-assets.ts";
import { limitsAreAdvisory, reportLimitViolations } from "./lib/check-limits.mts";
import { CONTROL_UI_LOCALE_ENTRIES } from "./lib/control-ui-i18n-config.ts";
import {
  MERMAID_RENDERER_ASSET,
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

// Each landed change can consume this much ratchet tolerance, so small increases
// may accumulate. The fixed startup JS ceiling bounds that cumulative creep.
const CONTROL_UI_STARTUP_JS_GZIP_TOLERANCE_BYTES = 512;
// Generated hashes are normalized; retain only the cross-toolchain variance floor.
const CONTROL_UI_GZIP_BUILD_VARIANCE_BYTES = 64;
const CONTROL_UI_STARTUP_CSS_GZIP_TARGET_BYTES = 45 * KIB;
// Approved growth for immediate Home and diagnostic frames, including shared header styles.
const CONTROL_UI_CSS_GZIP_GROWTH_BYTES = 1.5 * KIB;
const MERMAID_RENDERER_GZIP_BYTES = 256 * KIB;
const CONTROL_UI_LOCALE_GZIP_BYTES = 300 * KIB;

// Small, explicit headroom over the optimized baseline. Budget changes should
// accompany an intentional loading or chunking decision.
const controlUiPerformanceBudgets = {
  // Coordinator-approved full locale hints plus the warm-frame admission hint:
  // measured 13,962 B plus 64 B headroom.
  documentGzipBytes: 14_026,
  // Consolidated eager/route partitions measure 5/20/17 requests over HTTP/1.1.
  // Preserve the initial two-request headroom; route limits match their measured graphs.
  startupJsRequests: 7,
  chatBootJsRequests: 20,
  // A neutral controls chunk keeps other routes from loading the New Session renderer.
  newBootJsRequests: 17,
  // Initial shell plus shared route styles and the route's own stylesheet.
  chatBootCssRequests: 3,
  newBootCssRequests: 3,
  // Coordinator-accepted shipped feature cost after paydown.
  // Measured on main 5328b275: exact route totals, with no added headroom.
  // Coordinator-accepted native signing: +235 B in the shared lazy signer.
  // Chat reader stability: its anchor and row-admission code, measured +1,333 B.
  // Josh approved the member-welcome cost (2026-11-14): measured 1,313,182 B
  // (+1,215 B over main 97dd78cc) plus 64 B headroom.
  // Continuation wakes: measured 1,314,286 B (+979 B over main 7f234bd9) plus 64 B.
  // Ayaan approved the tool-call history cost (2026-11-16): measured +10,341 B
  // over its merge base plus 64 B headroom.
  // Approved publication task filtering: +90 B over 054fd978, with no added headroom.
  // Popover prompt cache hit rate (Ayaan shipped 2026-11-17): measured +737 B
  // over its merge base plus 64 B headroom.
  // Vyctor-approved navigation stack: +5,501 B vs paired base 1d82bed0.
  // Preserve the original main headroom; no additional margin.
  // Ayaan approved the Codex update recovery (2026-11-18): measured 1,332,226 B
  // (+911 B over paired base 1,331,315 B) plus 64 B headroom.
  // Ayaan approved the plugin composer task card (2026-11-19): measured 1,332,573 B
  // (+849 B over paired base 1,331,724 B) plus 64 B headroom.
  // Josh approved the transcript file-link availability cost (2026-11-20): measured
  // 1,333,835 B (+477 B over paired base 1,333,358 B at d5a99b07) plus 64 B headroom.
  // First-frame composer banner: lazy loading had removed the banner included in the
  // transcript file-link measurement; restoring it measured 1,334,416 B (+777 B over paired
  // base 1,333,639 B at a3357794) plus 64 B headroom.
  // Provider plugin labels on chat failure headings (standing merge authority):
  // measured 1,334,559 B (+89 B over paired base 1,334,470 B at d16017ca) plus 64 B headroom.
  // Voice API-key guidance: measured 1,335,688 B (+1,221 B over paired
  // base 1,334,467 B at e2973f93), with no added headroom.
  // Combined with b36ba3fed2: measured 1,335,757 B, retaining main's 64 B headroom.
  // Peter requested the single Daybreak toggle (2026-11-23): model-switch remap and
  // stale-program repair measured +451 B over paired base 1,334,559 B at 34c8570c; on top of
  // main's 1,335,821 B limit (which keeps its 64 B headroom) that is 1,336,272 B.
  // Talk status chimes (#204355): measured 1,336,653 B (+469 B over paired base 1,336,184 B at
  // 032a2b33), the synchronous iOS audio unlock plus three persisted cue prefs; lazy-loading
  // the gesture module measured at most -141 B and risks the unlock; plus 64 B headroom.
  // HTTP auth capability ownership: matched chat graph +908 B at e5386c0ca04c.
  // Preserve existing headroom; the startup growth allowance is unchanged.
  // No-access state for connections without read scopes: measured +315 B over paired base
  // 969dd67f (main already over this cap); cap set to main's 1,342,403 B + 315 B + 64 B.
  // Interrupted dictation recovery: hosted paired build at 80c100cc22c7 measured
  // 1,344,394 B. Allow 886 B for observed merge-ref drift (math allowance included).
  // Vyctor approved the sidebar auto-collapse beside Home (2026-12-10): measured 1,346,410 B
  // over main 3c93b400fa7e (+248 B), with no added headroom.
  // One transcript scrollTop writer: measured 1,346,775 B (+370 B over paired base 27fe099d);
  // allow +500 B for observed merge-ref drift, with no added headroom.
  // Opening-socket error retry (#218104): measured 1,346,304 B (+15 B over paired base 2e3b88a8)
  // plus 64 B headroom, less the 2,278 B math allowance added below.
  // Atlassian account IDs kept out of the bare Telegram token rule (#218075): hosted paired
  // build measured 1,349,275 B (+467 B over paired base 8d2c5d48, already over this cap)
  // plus 64 B headroom, less the 2,278 B math allowance added below.
  chatBootJsGzipBytes: 1_347_061,
  // The same shared lazy signer adds the coordinator-accepted +235 B here.
  // Same member-welcome approval: measured 815,742 B (+1,122 B over main) plus 64 B headroom.
  // Continuation wakes: measured 816,096 B (+390 B over main) plus 64 B.
  // Same popover cache hit rate: measured +408 B over its merge base plus 64 B.
  // Vyctor-approved navigation stack: +5,611 B vs paired base 1d82bed0.
  // Preserve the original main headroom; no additional margin.
  // No-access state: measured +315 B over paired base 969dd67f; main's 828,358 B + 315 B + 64 B.
  // Vyctor approved the prompt cache popover row (2026-12-10): measured 828,826 B on
  // 8caef416 over main 26050372, plus 64 B.
  // Vyctor approved the sidebar auto-collapse beside Home (2026-12-10): measured 829,713 B
  // over main 3c93b400fa7e (+380 B), with no added headroom.
  // One transcript scrollTop writer: hosted paired build measured +353 B over its merge base;
  // allow +500 B for observed merge-ref drift, with no added headroom.
  // Opening-socket error retry (#218104): measured 829,348 B (+15 B over paired base 2e3b88a8)
  // plus 64 B headroom.
  // Inactive-agent unread from the shared roster window (#217699): measured 830,492 B
  // (+364 B over paired base 97601790) plus 64 B headroom.
  // Atlassian account IDs kept out of the bare Telegram token rule (#218075): hosted paired
  // build measured 830,966 B (+467 B over paired base 8d2c5d48) plus 64 B headroom.
  newBootJsGzipBytes: 831_030,
  startupCssRequests: 1,
  // Solid 2 action/optimistic runtime adoption; offset tracked by HF-STARTUP-BUDGET.
  // Jacob Tomlinson approved +50 B for native inline views (2026-10-22).
  // The separate growth allowance stays 512 B; build variance is bounded above.
  startupJsGzipBytes: 325_131,
  // Keep 45 KiB advisory: tiny integrated changes must not exhaust the budget.
  // The fixed 50 KiB ceiling bounds accumulation of small changes.
  startupCssGzipBytes: 50 * KIB,
  // Same snapshot-save repair, measured shared chunk plus 64 B.
  // The same shared-chunk trade, measured plus 64 B.
  // Josh approved the key-warning delta: +2,527 B; inherited debt stays.
  // Same member-welcome approval, absorbing inherited debt: measured 572,080 B (+1,010 B over main)
  // plus 64 B headroom.
  // Continuation wakes: measured 572,376 B plus 64 B.
  // Vyctor-approved navigation stack: +4,803 B vs paired base 1d82bed0.
  // Preserve the original main headroom; no additional margin.
  largestJsGzipBytes: 577_243,
  // Route consolidation saves 4,189 B total CSS gzip while merging always-loaded
  // sheets. Approved 2026-10-22: 57,154 B plus the prior 53,400 / 52,337 headroom.
  largestCssGzipBytes: 58_315,
  // Coordinator-accepted shipped feature cost after paydown.
  // Measured on main a58dbe09: exact totals, with no added headroom.
  // Josh approved the member-welcome styles (2026-11-14), absorbing inherited debt:
  // measured 336,879 B gzip (+371 B over main) / 1,737,690 B raw (+771 B), plus 64 B each.
  // Ayaan approved the tool-call history styles (2026-11-16), absorbing inherited debt:
  // measured 337,248 B gzip (+209 B over main) / 1,740,170 B raw (+2,064 B), plus 64 B each.
  // Ayaan accepted the automations and catalog/Skill Workshop redesign styles (2026-11-22):
  // measured on main 265577c4 at 344,948 B gzip / 1,779,112 B raw, with no added headroom.
  // Track the remaining redesign CSS reductions in #203445; measure them with pnpm ui:check-performance.
  // Vyctor approved the Gridlines layout-fix batch (2026-11-25): main b21965c2 plus 30 of its
  // 34 CSS PRs measured 348,171 B gzip / 1,792,058 B raw; 512 B / 2,048 B cover the other four.
  // Josh approved moving the OpenClaw ID Access page from its plugin into core (2026-12-03):
  // its stylesheet now counts here. Measured 351,912 B gzip / 1,799,387 B raw, plus 64 B each.
  // Settings → Updates history and debug report styles (2026-12-04): measured
  // 352,885 B gzip / 1,801,055 B raw (+909 B / +1,604 B over the prior ceiling), plus 64 B each.
  // Vyctor approved the Projects grouped list (2026-12-10):
  // measured 353,239 B gzip / 1,801,735 B raw, plus 64 B each.
  // Vyctor approved the Outputs file name row (2026-12-10):
  // measured 353,313 B gzip on main d1f05be6e939 (+74 B), plus 64 B of headroom.
  // Vyctor approved the docked side conversation: gzip measured on d6634c3ad750, raw on 9f00e98c91f5.
  // The prompt cache popover measured 353,646 B gzip / 1,802,164 B raw on b0bbc6595911.
  // The approved 64 B of headroom fits the existing raw ceiling.
  // Vyctor approved the Home session name header (2026-12-10): with #216735 on main f9b634683567,
  // measured 353,671 B gzip (within the existing ceiling) / 1,802,559 B raw, with no added headroom.
  totalCssGzipBytes: 354_060,
  totalCssRawBytes: 1_805_518,
} satisfies Record<string, number>;
// Keep the measured math allowance separate from upstream baseline updates.
// Matched 60a0ffc99ca: 1,298,140 B + 192 B headroom = 1,296,054 B + 2,278 B.
controlUiPerformanceBudgets.chatBootJsGzipBytes += 2_278;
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
) {
  const file = `assets/${entry.name}`;
  const sourcePath = path.join(assetsDir, entry.name);
  const gzipPath = `${sourcePath}.gz`;
  const brotliPath = `${sourcePath}.br`;
  const rawBytes = fs.statSync(sourcePath).size;
  const type = entry.name.endsWith(".js") ? "js" : "css";
  const gzipSize = fs.statSync(gzipPath, { throwIfNoEntry: false })?.size;
  const brotliSize = fs.statSync(brotliPath, { throwIfNoEntry: false })?.size;
  // The Gateway serves identity when a requested compression sidecar is absent.
  const servedGzipBytes = gzipSize ?? rawBytes;
  const servedBrotliBytes = brotliSize ?? rawBytes;
  return {
    file,
    type,
    rawBytes,
    servedGzipBytes,
    servedBrotliBytes,
    ...measureControlUiBudgetAsset(
      fs.readFileSync(sourcePath, "utf8"),
      type === "js" ? (source) => normalize(normalizePluginDistributions(source)) : normalize,
      { gzipBytes: servedGzipBytes, brotliBytes: servedBrotliBytes },
      {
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
  return [...groups.values()];
}

export function collectControlUiPerformanceMetrics(distDir: string) {
  const assetsDir = path.join(distDir, "assets");
  const html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  const entries = fs.readdirSync(assetsDir, { withFileTypes: true });
  const normalize = createControlUiBudgetNormalizer(
    entries.filter((entry) => entry.isFile()).map((entry) => entry.name),
  );
  const compressionBootAssets = new Set(extractControlUiStartupAssetPaths(html));
  const assets = entries
    .filter((entry) => entry.isFile() && /\.(?:css|js)$/u.test(entry.name))
    .map((entry) => readAssetMetrics(assetsDir, entry, normalize, compressionBootAssets));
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
  // Preserve the historical entry budget; route preloads also account for the
  // measured immediate dynamic imports that it never included.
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
      CONTROL_UI_LOCALE_ENTRIES.length * 2,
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
      summarizeAssets([...group.base, ...group.configHints]).gzipBytes,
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
      baseActual !== undefined && baseActual > cap ? { actual: baseActual, cap } : undefined;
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
    `  measurement: generated asset hashes normalized for budgets; served sizes retain sidecars with identity fallback; Node ${process.version}`,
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
      (left, right) =>
        summarizeAssets([...right.base, ...right.configHints]).gzipBytes -
          summarizeAssets([...left.base, ...left.configHints]).gzipBytes ||
        left.locale.localeCompare(right.locale),
    )[0]!;
    const largestLocalePairSummary = summarizeAssets([
      ...largestLocalePair.base,
      ...largestLocalePair.configHints,
    ]);
    lines.push(
      `  locale catalog JS: ${formatAssetSummary(summarizeAssets(metrics.localeCatalogs))} (largest pair: ${largestLocalePair.locale}, ${formatControlUiPerformanceBytes(largestLocalePairSummary.gzipBytes)} gzip; limits: 1 base + 1 config-hint asset per locale, ${formatControlUiPerformanceBytes(CONTROL_UI_LOCALE_GZIP_BYTES)} combined; forbidden at startup)`,
    );
    for (const group of localeGroups.toSorted((left, right) =>
      left.locale.localeCompare(right.locale),
    )) {
      const baseBytes = summarizeAssets(group.base).gzipBytes;
      const configHintBytes = summarizeAssets(group.configHints).gzipBytes;
      const pairBytes = baseBytes + configHintBytes;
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
  // Keep inherited overages visible even when the build only reports budgets.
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
