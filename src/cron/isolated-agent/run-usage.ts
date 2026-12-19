import {
  asNonNegativeFiniteNumber,
  asPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import {
  createUsageAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
} from "../../agents/embedded-agent-runner/usage-accumulator.js";
import { recordFastModeDeclined } from "../../agents/fast-mode.js";
import { deriveContextPromptTokens, hasBillableUsage } from "../../agents/usage.js";
import { projectSessionBillingSnapshot } from "../../config/sessions/session-entry-usage.js";
import type { SessionFastModeFields } from "../../config/sessions/types.js";
import { emitTrustedDiagnosticEvent, isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  freezeDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { projectCronRunUsage } from "../run-telemetry.js";
import type { CronRunTelemetry } from "../types.js";
import type { PreparedCronRunContext } from "./run-prepare.js";
import { DEFAULT_CONTEXT_TOKENS } from "./run.runtime.js";
import type { CronCompletedPromptRun } from "./run.types.js";

const cronContextRuntimeLoader = createLazyImportLoader(() => import("./run-context.runtime.js"));

export function resolveCronRunUsage(runs: readonly CronCompletedPromptRun[]) {
  if (runs.length === 1) {
    return runs[0]?.runResult.meta?.agentMeta?.usage;
  }
  const accumulated = createUsageAccumulator();
  for (const { runResult } of runs) {
    const usage = runResult.meta?.agentMeta?.usage;
    if (!usage) {
      continue;
    }
    const bucketTotal =
      (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    mergeUsageIntoAccumulator(accumulated, {
      ...usage,
      total: Math.max(bucketTotal, asNonNegativeFiniteNumber(usage.total) ?? 0),
    });
  }
  return toNormalizedUsage(accumulated);
}

export function applyCronRunUsage(
  prepared: PreparedCronRunContext,
  runs: readonly CronCompletedPromptRun[],
): CronRunTelemetry["usage"] {
  // A yielded turn has several prompt runs; a resumed run may launch at standard speed and
  // report nothing, so keep the latest refusal any run of this turn confirmed.
  const declinedRun = runs.findLast((run) => run.runResult.meta?.agentMeta?.fastModeDeclined);
  const fastModeDeclined = recordFastModeDeclined({
    agentMeta: declinedRun?.runResult.meta?.agentMeta,
    provider: declinedRun?.runResult.meta?.agentMeta?.provider ?? declinedRun?.fallbackProvider,
    model: declinedRun?.runResult.meta?.agentMeta?.model ?? declinedRun?.fallbackModel,
    session: prepared.runSessionKey,
  });
  if (fastModeDeclined) {
    const fastFields: SessionFastModeFields = prepared.cronSession.sessionEntry;
    fastFields._fastModeDeclined = fastModeDeclined;
  }
  const usage = resolveCronRunUsage(runs);
  // Finalization already committed context after compaction. Only replace billing
  // here, including a measured zero or an explicit report of unavailable usage.
  Object.assign(prepared.cronSession.sessionEntry, projectSessionBillingSnapshot(usage, undefined));
  return projectCronRunUsage(usage);
}

export async function recordCronRunUsage(params: {
  prepared: PreparedCronRunContext;
  runs: readonly CronCompletedPromptRun[];
  contextTokens?: number;
}): Promise<void> {
  const { prepared, runs } = params;
  const billableRuns = runs.filter(({ runResult }) => {
    const meta = runResult.meta?.agentMeta;
    return hasBillableUsage(meta?.usage) || hasBillableUsage(meta?.diagnosticUsage);
  });
  if (billableRuns.length === 0) {
    return;
  }
  const { estimateAggregateUsageCostAsync } = await import("../../utils/usage-format.js");
  const { captureModelCostPricing } = await import("../../model-catalog/usage-pricing.js");
  let pricing: ReturnType<typeof captureModelCostPricing> | undefined;
  let estimatedCostUsd: number | undefined = 0;
  let hasSessionUsage = false;
  for (const run of billableRuns) {
    const result = run.runResult;
    const meta = result.meta?.agentMeta;
    const usage = meta?.usage;
    const diagnosticUsage = meta?.diagnosticUsage ?? usage;
    const provider = meta?.provider ?? run.fallbackProvider;
    const model = meta?.model ?? run.fallbackModel;
    const prepareCost = async () =>
      (
        await (pricing ??= captureModelCostPricing(
          prepared.cfgWithAgentDefaults,
          prepared.agentDir,
        ))
      ).resolve(provider, model);
    if (hasBillableUsage(usage)) {
      hasSessionUsage = true;
      const cost = asNonNegativeFiniteNumber(
        await estimateAggregateUsageCostAsync({ usage, prepareCost }),
      );
      estimatedCostUsd =
        estimatedCostUsd !== undefined && cost !== undefined ? estimatedCostUsd + cost : undefined;
    }
    if (
      !isDiagnosticsEnabled(prepared.cfgWithAgentDefaults) ||
      !hasBillableUsage(diagnosticUsage)
    ) {
      continue;
    }
    const input = diagnosticUsage.input ?? 0;
    const output = diagnosticUsage.output ?? 0;
    const cacheRead = diagnosticUsage.cacheRead ?? 0;
    const cacheWrite = diagnosticUsage.cacheWrite ?? 0;
    const promptTokens = input + cacheRead + cacheWrite;
    const bucketTotalTokens = promptTokens + output;
    const total =
      typeof diagnosticUsage.total === "number" && Number.isFinite(diagnosticUsage.total)
        ? Math.max(bucketTotalTokens, diagnosticUsage.total)
        : bucketTotalTokens;
    const costUsd = asNonNegativeFiniteNumber(
      await estimateAggregateUsageCostAsync({ usage: diagnosticUsage, prepareCost }),
    );
    const contextUsedTokens = deriveContextPromptTokens({
      lastCallUsage: meta?.lastCallUsage,
      promptTokens: meta?.promptTokens,
      usage,
    });
    const contextTokens =
      (result === runs.at(-1)?.runResult ? params.contextTokens : undefined) ??
      asPositiveFiniteNumber(meta?.contextTokens) ??
      (await cronContextRuntimeLoader.load()).resolveModelContextTokenProjection({
        cfg: prepared.cfgWithAgentDefaults,
        provider,
        model,
        allowAsyncLoad: false,
      }).contextTokens ??
      DEFAULT_CONTEXT_TOKENS;
    emitTrustedDiagnosticEvent({
      type: "model.usage",
      ...(result.diagnosticTrace
        ? {
            trace: freezeDiagnosticTraceContext(
              createChildDiagnosticTraceContext(result.diagnosticTrace),
            ),
          }
        : {}),
      sessionKey: prepared.runSessionKey,
      sessionId: prepared.currentRunSessionId(),
      channel: "cron",
      agentId: prepared.agentId,
      provider,
      model,
      usage: { input, output, cacheRead, cacheWrite, promptTokens, total },
      lastCallUsage: meta?.lastCallUsage,
      context: {
        limit: contextTokens,
        ...(contextUsedTokens !== undefined ? { used: contextUsedTokens } : {}),
      },
      ...(costUsd !== undefined ? { costUsd } : {}),
      durationMs: run.runEndedAt - run.runStartedAt,
    });
  }
  if (hasSessionUsage && prepared.cronSession.sessionEntry.usageReport?.state !== "unavailable") {
    prepared.cronSession.sessionEntry.estimatedCostUsd = estimatedCostUsd;
  }
}
