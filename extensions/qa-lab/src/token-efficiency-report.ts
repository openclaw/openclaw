import {
  formatCacheMisses,
  formatRuntimeCacheCount as formatOptionalCount,
} from "./agentic-parity-cache-usage.js";
import type { QaParitySuiteSummary } from "./agentic-parity-report.js";
import { pushQaReportListSection } from "./report.js";
import type { RuntimeId } from "./runtime-id.js";
import {
  hasCompleteCodexYieldUsage,
  normalizeRuntimePair,
  resolveRuntimeParityUsagePolicy,
  runtimeParityCellStatus,
} from "./runtime-parity.js";
import type { RuntimeParityCell, RuntimeParityResult } from "./runtime-parity.types.js";

type ProcessedTokenEvidence = "measured" | "derived" | "unavailable";

const DEFAULT_THRESHOLD_PERCENT = 15;
const ZERO_AGGREGATE_RUNTIME = {
  totalTokens: 0,
  processedTokens: 0,
  processedTokenEvidence: "unavailable",
  cacheReadTokens: null,
  cacheWriteTokens: null,
  cacheMissCount: null,
  cacheMissInputTokens: null,
  p50PerScenario: 0,
  p90PerScenario: 0,
} as const;
const ZERO_AGGREGATE = {
  openclaw: { ...ZERO_AGGREGATE_RUNTIME },
  codex: { ...ZERO_AGGREGATE_RUNTIME },
  deltaPercent: 0,
  flaggedScenarios: [],
  savingsScenarios: [],
};

function normalizeTokenCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function deltaPercent(openclawTotalTokens: number, codexTotalTokens: number): number {
  if (openclawTotalTokens === 0) {
    return codexTotalTokens === 0 ? 0 : 100;
  }
  return ((codexTotalTokens - openclawTotalTokens) / openclawTotalTokens) * 100;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = values.toSorted((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function formatPercent(value: number) {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}%`;
}

function formatProcessedCount(
  usage: Pick<TokenEfficiencyRuntimeUsage, "processedTokens" | "processedTokenEvidence">,
): string {
  return usage.processedTokenEvidence === "unavailable" ? "N/A" : String(usage.processedTokens);
}

function formatProcessedDelta(params: {
  deltaPercent: number;
  openclaw: Pick<TokenEfficiencyRuntimeUsage, "processedTokenEvidence">;
  codex: Pick<TokenEfficiencyRuntimeUsage, "processedTokenEvidence">;
}): string {
  return params.openclaw.processedTokenEvidence === "unavailable" ||
    params.codex.processedTokenEvidence === "unavailable"
    ? "N/A"
    : formatPercent(params.deltaPercent);
}

function runtimeUsage(cell: RuntimeParityCell) {
  const inputTokens = normalizeTokenCount(cell.usage.inputTokens);
  const outputTokens = normalizeTokenCount(cell.usage.outputTokens);
  const totalTokens = normalizeTokenCount(cell.usage.totalTokens);
  const cacheReadTokens =
    cell.usage.cacheRead === undefined ? null : normalizeTokenCount(cell.usage.cacheRead);
  const cacheWriteTokens =
    cell.usage.cacheWrite === undefined ? null : normalizeTokenCount(cell.usage.cacheWrite);
  const cacheDiagnostics = cell.cacheDiagnostics;
  const baseProcessedTokens = inputTokens + outputTokens;
  const completeCacheTelemetry =
    cacheDiagnostics === undefined ||
    cacheDiagnostics.cacheTelemetryTurns === cacheDiagnostics.assistantTurns;
  const unaccountedCacheTokens =
    totalTokens - baseProcessedTokens - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0);
  let processedTokens = baseProcessedTokens;
  let processedTokenEvidence: ProcessedTokenEvidence = "unavailable";
  // Aggregate counters can omit an unmeasured turn. Only exact accounting
  // proves that omitted nonnegative cache reads and writes were both zero.
  if (
    cacheWriteTokens !== null &&
    unaccountedCacheTokens >= 0 &&
    (cacheReadTokens === null || unaccountedCacheTokens === 0) &&
    (completeCacheTelemetry || unaccountedCacheTokens === 0)
  ) {
    processedTokens += cacheWriteTokens;
    processedTokenEvidence = "measured";
  } else if (cacheReadTokens !== null && cacheWriteTokens === null && completeCacheTelemetry) {
    const derivedCacheWriteTokens = totalTokens - baseProcessedTokens - cacheReadTokens;
    if (derivedCacheWriteTokens >= 0) {
      processedTokens += derivedCacheWriteTokens;
      processedTokenEvidence = "derived";
    }
  } else if (totalTokens === baseProcessedTokens) {
    // Nonnegative usage components prove both missing cache counters are zero.
    processedTokenEvidence = "derived";
  }
  return {
    runtimeSelection: cell.runtimeSelection,
    ...(cell.cacheDiagnostics?.continuity
      ? { cacheContinuity: cell.cacheDiagnostics.continuity }
      : {}),
    usageRuntimes: cell.usageRuntimes,
    inputTokens,
    outputTokens,
    totalTokens,
    processedTokens,
    processedTokenEvidence,
    cacheReadTokens,
    cacheWriteTokens,
    cacheMisses:
      cacheDiagnostics && cacheDiagnostics.cacheTelemetryTurns > 0
        ? cacheDiagnostics.cacheMisses
        : null,
    unmeasuredPostWarmTurns: cacheDiagnostics?.unmeasuredPostWarmTurns ?? null,
    toolCallCount: cell.toolCalls.length,
  };
}

type TokenEfficiencyRuntimeUsage = ReturnType<typeof runtimeUsage>;

function toolNamesForCells(openclaw: RuntimeParityCell, codex: RuntimeParityCell): string[] {
  return [
    ...new Set([...openclaw.toolCalls, ...codex.toolCalls].map((call) => call.tool)),
  ].toSorted((left, right) => left.localeCompare(right));
}

function buildRow(params: {
  result: RuntimeParityResult;
  usageSource: "live-usage" | "mock-estimate";
}) {
  const openclaw = runtimeUsage(params.result.cells.openclaw);
  const codex = runtimeUsage(params.result.cells.codex);
  const comparable =
    openclaw.processedTokenEvidence !== "unavailable" &&
    codex.processedTokenEvidence !== "unavailable";
  const delta = comparable ? deltaPercent(openclaw.processedTokens, codex.processedTokens) : 0;
  const flagged = params.usageSource === "live-usage" && delta > DEFAULT_THRESHOLD_PERCENT;
  const classification =
    delta > DEFAULT_THRESHOLD_PERCENT
      ? "regression"
      : delta < -DEFAULT_THRESHOLD_PERCENT
        ? "savings"
        : "neutral";
  return {
    scenarioId: params.result.scenarioId,
    usageSource: params.usageSource,
    openclaw,
    codex,
    deltaPercent: delta,
    classification,
    flagged,
    toolsUsed: toolNamesForCells(params.result.cells.openclaw, params.result.cells.codex),
  };
}

type TokenEfficiencyRow = ReturnType<typeof buildRow>;

function sumKnownCounts(values: readonly (number | null)[]): number | null {
  let total = 0;
  for (const value of values) {
    if (value === null) {
      return null;
    }
    total += value;
  }
  return total;
}

function buildAggregateRuntime(rows: readonly TokenEfficiencyRow[], runtime: RuntimeId) {
  const usages = rows.map((row) => row[runtime]);
  const processedTotals = usages.map((usage) => usage.processedTokens);
  const processedTokenEvidence: ProcessedTokenEvidence = usages.some(
    (usage) => usage.processedTokenEvidence === "unavailable",
  )
    ? "unavailable"
    : usages.some((usage) => usage.processedTokenEvidence === "derived")
      ? "derived"
      : "measured";
  return {
    totalTokens: usages.reduce((sum, usage) => sum + usage.totalTokens, 0),
    processedTokens: processedTotals.reduce((sum, value) => sum + value, 0),
    processedTokenEvidence,
    cacheReadTokens: sumKnownCounts(usages.map((usage) => usage.cacheReadTokens)),
    cacheWriteTokens: sumKnownCounts(usages.map((usage) => usage.cacheWriteTokens)),
    cacheMissCount: sumKnownCounts(
      usages.map((usage) =>
        usage.unmeasuredPostWarmTurns?.length ? null : (usage.cacheMisses?.length ?? null),
      ),
    ),
    cacheMissInputTokens: sumKnownCounts(
      usages.map((usage) =>
        usage.unmeasuredPostWarmTurns?.length
          ? null
          : (usage.cacheMisses?.reduce((sum, cacheMiss) => sum + cacheMiss.inputTokens, 0) ?? null),
      ),
    ),
    p50PerScenario:
      processedTokenEvidence === "unavailable" ? null : percentile(processedTotals, 50),
    p90PerScenario:
      processedTokenEvidence === "unavailable" ? null : percentile(processedTotals, 90),
  };
}

function buildAggregate(rows: readonly TokenEfficiencyRow[]) {
  const openclaw = buildAggregateRuntime(rows, "openclaw");
  const codex = buildAggregateRuntime(rows, "codex");
  const comparable =
    openclaw.processedTokenEvidence !== "unavailable" &&
    codex.processedTokenEvidence !== "unavailable";
  return {
    openclaw,
    codex,
    deltaPercent: comparable ? deltaPercent(openclaw.processedTokens, codex.processedTokens) : 0,
    flaggedScenarios: rows.filter((row) => row.flagged).map((row) => row.scenarioId),
    savingsScenarios: rows
      .filter((row) => row.classification === "savings")
      .map((row) => row.scenarioId),
  };
}

function liveEvidenceFailures(row: TokenEfficiencyRow): string[] {
  const failures: string[] = [];
  for (const runtime of ["openclaw", "codex"] as const) {
    if (row[runtime].processedTokenEvidence === "unavailable") {
      failures.push(
        `${row.scenarioId} ${runtime} live processed-token usage cannot be verified from cache-write telemetry or coherent cache-read totals`,
      );
    }
  }
  return failures;
}

function liveCaptureFailures(
  scenarioId: string,
  runtime: RuntimeId,
  cell: RuntimeParityResult["cells"][RuntimeId],
): string[] {
  const { usage, runtimeSelection, usageRuntimes } = cell;
  const failures: string[] = [];
  const status = runtimeParityCellStatus(cell);
  if (status !== "pass") {
    failures.push(`${scenarioId} ${runtime}: status=${status}; unsuccessful pair excluded.`);
  }
  if (usage.totalTokens === 0) {
    failures.push(`${scenarioId} ${runtime} live usage totalTokens=0`);
  }
  if (
    runtimeSelection !== "configured" ||
    usageRuntimes?.length !== 1 ||
    usageRuntimes[0] !== runtime
  ) {
    failures.push(
      `${scenarioId} ${runtime}: expected configured ${runtime} usage, selection=${runtimeSelection ?? "unknown"}, observed=${usageRuntimes?.join(",") || "unknown"}`,
    );
  }
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    const value: unknown = usage[key];
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value < 0
    ) {
      failures.push(`${scenarioId} ${runtime} live usage ${key} must be a non-negative integer`);
    }
  }
  return failures;
}

export function buildTokenEfficiencyReport(params: {
  summary: QaParitySuiteSummary;
  generatedAt?: string;
}) {
  const providerMode = params.summary.run?.providerMode;
  const runtimePair = normalizeRuntimePair(params.summary.run?.runtimePair);
  const liveUsage = providerMode?.startsWith("live-") === true;
  const usageSource: TokenEfficiencyRow["usageSource"] = liveUsage ? "live-usage" : "mock-estimate";
  const cacheExclusions: string[] = [];
  const parityResults = params.summary.scenarios
    .map((scenario) => scenario.runtimeParity)
    .filter((result): result is RuntimeParityResult => Boolean(result));

  // Keep measured rows, but a live report cannot pass on a completed prefix alone.
  const missingCaptures = liveUsage
    ? params.summary.scenarios
        .filter((scenario) => !scenario.runtimeParity)
        .map((scenario) => `${scenario.name}: runtime parity capture missing`)
    : [];
  const notApplicableScenarios = parityResults.flatMap((result) => {
    const usage = resolveRuntimeParityUsagePolicy(result.runtimeParityUsage);
    return usage.expectation === "not-applicable"
      ? [{ scenarioId: result.scenarioId, reason: usage.reason }]
      : [];
  });
  const usageApplicableResults = parityResults.filter(
    (result) =>
      resolveRuntimeParityUsagePolicy(result.runtimeParityUsage).expectation ===
      "assistant-message-required",
  );
  if (usageApplicableResults.length === 0) {
    const noApplicableReason =
      parityResults.length === 0
        ? "No runtime parity captures were present in the suite summary."
        : "No usage-applicable runtime parity captures were present in the suite summary.";
    return {
      status: liveUsage ? "evaluated" : "skipped",
      runtimePair,
      generatedAt: params.generatedAt ?? new Date().toISOString(),
      ...(providerMode ? { providerMode } : {}),
      thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
      rows: [],
      notApplicableScenarios,
      aggregate: ZERO_AGGREGATE,
      pass: !liveUsage,
      costDiagnosticPass: !liveUsage,
      failures: liveUsage ? [noApplicableReason, ...missingCaptures] : [],
      cachePass: liveUsage ? false : undefined,
      cacheFailures: liveUsage ? [noApplicableReason, ...missingCaptures] : [],
      cacheExclusions,
      ...(liveUsage ? {} : { skipReason: noApplicableReason }),
      notes: [
        parityResults.length === 0
          ? "Token efficiency requires runtime-pair summaries with RuntimeParityResult cells."
          : "Token efficiency requires at least one assistant-message usage capture.",
      ],
    } as const;
  }

  const captureFailures: string[] = [];
  const measuredResults = usageApplicableResults.filter((result) => {
    if (!liveUsage) {
      return true;
    }
    const failures = runtimePair.flatMap((runtime) =>
      liveCaptureFailures(result.scenarioId, runtime, result.cells[runtime]),
    );
    if (!failures.length && !hasCompleteCodexYieldUsage(result.cells.codex)) {
      const captured = buildRow({ result, usageSource });
      failures.push(
        `${result.scenarioId} codex: missing billed assistant usage for a sessions_yield turn; pair excluded. Captured processed tokens: openclaw=${formatProcessedCount(captured.openclaw)}, codex=${formatProcessedCount(captured.codex)}${captured.flagged ? ` (already ${formatPercent(captured.deltaPercent)} vs OpenClaw, above the ${DEFAULT_THRESHOLD_PERCENT}% threshold)` : ""}.`,
      );
    }
    captureFailures.push(...failures);
    return failures.length === 0;
  });
  const rows = measuredResults.map((result) =>
    buildRow({
      result,
      usageSource,
    }),
  );
  const aggregate = rows.length ? buildAggregate(rows) : ZERO_AGGREGATE;
  const evidenceFailures: string[] = [];
  const failures = rows.flatMap((row) => {
    const rowFailures = liveUsage ? liveEvidenceFailures(row) : [];
    evidenceFailures.push(...rowFailures);
    if (row.flagged) {
      rowFailures.push(
        `${row.scenarioId} token delta=${formatPercent(row.deltaPercent)} exceeds ${DEFAULT_THRESHOLD_PERCENT.toFixed(1)}% Codex increase threshold`,
      );
    }
    return rowFailures;
  });
  failures.push(...missingCaptures, ...captureFailures);
  evidenceFailures.push(...missingCaptures, ...captureFailures);
  const cacheFailures = [...evidenceFailures];
  let comparisons = 0;
  if (liveUsage) {
    for (const row of rows) {
      for (const runtime of runtimePair) {
        const proof = row[runtime].cacheContinuity;
        if (
          proof?.evidenceComplete &&
          row.scenarioId === "runtime-long-context-cache-stability" &&
          runtime === "codex"
        ) {
          cacheExclusions.push(
            `${row.scenarioId} ${runtime}: intentional upstream Codex reasoning retention; diagnostics retained, excluded from the cache verdict.`,
          );
          continue;
        }
        comparisons += proof?.evidenceComplete ? proof.comparisons : 0;
        const findings = proof?.evidenceComplete
          ? proof.failures
          : [
              ...(proof?.failures ?? []),
              "provider cache-continuity evidence missing or incomplete",
            ];
        cacheFailures.push(
          ...findings.map((finding) => `${row.scenarioId} ${runtime}: ${finding}`),
        );
      }
    }
    if (comparisons === 0) {
      cacheFailures.push("No same-session, same-model repeated requests were verified.");
    }
  }

  return {
    status: liveUsage ? "evaluated" : "estimated",
    ...(liveUsage && rows.length ? { runtimeSelection: "configured" as const } : {}),
    runtimePair,
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    ...(providerMode ? { providerMode } : {}),
    thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
    rows,
    notApplicableScenarios,
    aggregate,
    pass: liveUsage ? cacheFailures.length === 0 : failures.length === 0,
    costDiagnosticPass: failures.length === 0,
    failures,
    cachePass: liveUsage ? cacheFailures.length === 0 : undefined,
    cacheFailures,
    cacheExclusions,
    skipReason: undefined,
    notes: [
      "Token totals are read from RuntimeParityCell.usage, which is captured from normalized AssistantMessage.usage.",
      "Efficiency deltas and percentiles compare newly processed uncached input, cache-write input, and output; reused cached input remains separately reported and never masks a regression.",
      "Missing cache-write counts are derived only when measured cache reads and coherent usage totals prove the exact processed input; otherwise live efficiency proof fails.",
      "Legacy cache-miss columns show measured zero-read misses; the continuity verdict also detects partial post-warm cache losses.",
      "Codex savings are reported as savings and do not fail the gate; only positive Codex-over-OpenClaw live deltas exceed the threshold.",
      usageSource === "mock-estimate"
        ? "Mock-provider token totals are labeled as estimates and do not block the token-efficiency gate."
        : "Cost accounting uses normalized assistant usage; cache continuity separately reconciles final provider counters.",
    ],
  } as const;
}

type TokenEfficiencyReport = ReturnType<typeof buildTokenEfficiencyReport>;

export function renderTokenEfficiencyMarkdownReport(report: TokenEfficiencyReport): string {
  const lines = [
    `# OpenClaw Runtime Token Efficiency - ${report.runtimePair[0]} vs ${report.runtimePair[1]}`,
    "",
    `- Generated at: ${report.generatedAt}`,
    ...(report.providerMode ? [`- Provider mode: ${report.providerMode}`] : []),
    `- Verdict: ${report.status === "skipped" ? "skipped" : report.pass ? "pass" : "fail"}`,
    `- Usage source: ${report.rows[0]?.usageSource ?? "none"}`,
    ...(report.rows[0]?.usageSource === "live-usage"
      ? ["- Runtime selection: configured (verified against assistant usage)"]
      : []),
    `- Threshold: Codex processed-token increase > ${report.thresholdPercent.toFixed(1)}%`,
    "",
  ];

  if (report.skipReason) {
    lines.push(`- Skip reason: ${report.skipReason}`, "");
  }
  if (report.cachePass !== undefined) {
    lines.push(
      `- Cache continuity gate: ${report.cachePass ? "pass" : "fail"}`,
      "- Cross-runtime cost comparison is diagnostic only.",
      "",
    );
    pushQaReportListSection(lines, "Cache Continuity Failures", report.cacheFailures);
    pushQaReportListSection(lines, "Excluded Cache Checks", report.cacheExclusions);
  }

  lines.push(
    "## Aggregate Metrics",
    "",
    "| Runtime | Processed tokens | Total tokens | Cached input | Cache writes | Post-warm cache misses | p50 per scenario | p90 per scenario |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| openclaw | ${formatProcessedCount(report.aggregate.openclaw)} | ${report.aggregate.openclaw.totalTokens} | ${formatOptionalCount(report.aggregate.openclaw.cacheReadTokens)} | ${formatOptionalCount(report.aggregate.openclaw.cacheWriteTokens)} | ${formatOptionalCount(report.aggregate.openclaw.cacheMissCount)} | ${formatOptionalCount(report.aggregate.openclaw.p50PerScenario)} | ${formatOptionalCount(report.aggregate.openclaw.p90PerScenario)} |`,
    `| codex | ${formatProcessedCount(report.aggregate.codex)} | ${report.aggregate.codex.totalTokens} | ${formatOptionalCount(report.aggregate.codex.cacheReadTokens)} | ${formatOptionalCount(report.aggregate.codex.cacheWriteTokens)} | ${formatOptionalCount(report.aggregate.codex.cacheMissCount)} | ${formatOptionalCount(report.aggregate.codex.p50PerScenario)} | ${formatOptionalCount(report.aggregate.codex.p90PerScenario)} |`,
    `| delta | ${formatProcessedDelta({ deltaPercent: report.aggregate.deltaPercent, openclaw: report.aggregate.openclaw, codex: report.aggregate.codex })} |  |  |  |  |  |  |`,
    "",
  );

  if (report.rows.length > 0) {
    lines.push(
      "## Scenario Efficiency",
      "",
      "| Scenario | Source | OpenClaw processed/in/out/cached/written/total/tools | Codex processed/in/out/cached/written/total/tools | Processed-token delta | Classification | Flagged | OpenClaw cache misses | Codex cache misses | Tools used |",
      "| --- | --- | ---: | ---: | ---: | --- | --- | --- | --- | --- |",
    );
    for (const row of report.rows) {
      lines.push(
        `| ${row.scenarioId} | ${row.usageSource} | ${formatProcessedCount(row.openclaw)}/${row.openclaw.inputTokens}/${row.openclaw.outputTokens}/${formatOptionalCount(row.openclaw.cacheReadTokens)}/${formatOptionalCount(row.openclaw.cacheWriteTokens)}/${row.openclaw.totalTokens}/${row.openclaw.toolCallCount} | ${formatProcessedCount(row.codex)}/${row.codex.inputTokens}/${row.codex.outputTokens}/${formatOptionalCount(row.codex.cacheReadTokens)}/${formatOptionalCount(row.codex.cacheWriteTokens)}/${row.codex.totalTokens}/${row.codex.toolCallCount} | ${formatProcessedDelta({ deltaPercent: row.deltaPercent, openclaw: row.openclaw, codex: row.codex })} | ${row.classification} | ${row.flagged ? "yes" : "no"} | ${formatCacheMisses(row.openclaw.cacheMisses, row.openclaw.unmeasuredPostWarmTurns, "input")} | ${formatCacheMisses(row.codex.cacheMisses, row.codex.unmeasuredPostWarmTurns, "input")} | ${row.toolsUsed.join(", ")} |`,
      );
    }
    lines.push("");
  }

  if (report.notApplicableScenarios.length > 0) {
    pushQaReportListSection(
      lines,
      "Usage Not Applicable",
      report.notApplicableScenarios.map((scenario) => `${scenario.scenarioId}: ${scenario.reason}`),
    );
  }

  if (report.failures.length > 0) {
    pushQaReportListSection(lines, "Cost Comparison Findings", report.failures);
  }

  pushQaReportListSection(lines, "Notes", report.notes);

  return lines.join("\n");
}
