import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliJsonlStreamingParserOptions, CliUsage } from "./cli-output-contracts.js";
import {
  isClaudeStreamJsonDialect,
  isGeminiStreamJsonDialect,
  isClaudeSubagentRecord,
  readCliUsage,
  isCliTokenCount,
  readCliOutputCount,
  readCliTotalCount,
  measureCliUsage,
  readCliUsageMeasurement,
} from "./cli-output-records.js";
import { boundCliStreamIds } from "./cli-output-tool-tracker.js";
import {
  createUsageAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
} from "./embedded-agent-runner/usage-accumulator.js";
import {
  deriveSessionTotalTokens,
  normalizeUsage,
  type NormalizedUsage,
  USAGE_COST_COMPONENTS,
  type UsageLike,
} from "./usage.js";

type CallMeasurement = {
  raw?: UsageLike;
  known?: NormalizedUsage;
  final: boolean;
  refinedByDelta?: boolean;
};

function refineMeasurement(previous: UsageLike | undefined, patch: UsageLike): UsageLike {
  if (!previous) {
    return patch;
  }
  const raw = {
    ...previous,
    ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v != null)),
  };
  if (
    patch.cache_creation == null &&
    patch.cache_creation_input_tokens != null &&
    patch.cache_creation_input_tokens !== previous.cache_creation_input_tokens
  ) {
    delete raw.cache_creation;
  }
  if (readCliTotalCount(previous) != null) {
    const replacement = readCliTotalCount(patch);
    const before = normalizeUsage(previous);
    const after = normalizeUsage(raw);
    if (
      replacement != null ||
      USAGE_COST_COMPONENTS.some((key) => (before?.[key] ?? 0) !== (after?.[key] ?? 0))
    ) {
      delete raw.total;
      delete raw.totalTokens;
      delete raw.total_tokens;
      if (replacement != null) {
        raw.total = replacement;
      }
    }
  }
  return raw;
}

function querySubtotal(calls: Iterable<CallMeasurement>, partial?: NormalizedUsage) {
  const sum = createUsageAccumulator();
  for (const call of calls) {
    mergeUsageIntoAccumulator(sum, call.known);
  }
  if (partial) {
    for (const key of USAGE_COST_COMPONENTS) {
      sum[key] = Math.max(sum[key], partial[key] ?? 0);
    }
    sum.cacheWrite1h = Math.max(sum.cacheWrite1h ?? 0, partial.cacheWrite1h ?? 0);
    sum.total = Math.max(
      sum.total,
      partial.total ?? 0,
      sum.input + sum.output + sum.cacheRead + sum.cacheWrite,
    );
  }
  return toNormalizedUsage(sum);
}

function retainMeasuredBuckets(
  report: NormalizedUsage,
  normalized: NormalizedUsage | undefined,
  calls: Iterable<CallMeasurement>,
): NormalizedUsage {
  if (
    report.total === undefined ||
    !normalized ||
    USAGE_COST_COMPONENTS.every((key) => normalized[key] !== undefined)
  ) {
    return report;
  }
  const known = querySubtotal(calls);
  if (!known) {
    return report;
  }
  const merged = { ...report };
  for (const key of [...USAGE_COST_COMPONENTS, "cacheWrite1h"] as const) {
    if (normalized[key] === undefined && known[key] !== undefined) {
      merged[key] = known[key];
    }
  }
  // Inheriting a numeric read bucket also inherits its coverage. An
  // authoritative read, even zero, replaces both.
  if (normalized.cacheRead === undefined && !report.cacheTelemetry && known.cacheTelemetry) {
    merged.cacheTelemetry = known.cacheTelemetry;
    if (
      known.cacheUnmeasuredInput !== undefined &&
      merged.input === known.input &&
      merged.cacheWrite === known.cacheWrite
    ) {
      merged.cacheUnmeasuredInput = known.cacheUnmeasuredInput;
    }
  }
  return USAGE_COST_COMPONENTS.reduce((sum, key) => sum + (merged[key] ?? 0), 0) <= report.total
    ? merged
    : report;
}

export function createCliUsageObserver(
  params: Pick<
    CliJsonlStreamingParserOptions,
    "backend" | "providerId" | "onUsage" | "onContextTokens"
  >,
  budget?: { readonly exhausted: boolean },
) {
  const claude = isClaudeStreamJsonDialect(params);
  const gemini = isGeminiStreamJsonDialect(params);
  let closed = createUsageAccumulator();
  const calls = new Map<string | undefined, CallMeasurement>();
  let streamId: string | undefined;
  let hasClosedQuery = false;
  let nativeTurns = false;
  let nativeCompletion:
    | {
        prior: ReturnType<typeof createUsageAccumulator>;
        priorMissing: boolean;
        priorHadQuery: boolean;
        known?: NormalizedUsage;
        complete: boolean;
      }
    | undefined;
  let missingClosedUsage = false;
  let awaitingFinal = false;
  let settledDiagnostic: NormalizedUsage | undefined;
  let queryContext: CliUsage | undefined;

  const identityFields = new Set([
    ...(params.backend.sessionIdFields ?? []),
    "session_id",
    "sessionId",
    "conversation_id",
    "conversationId",
    "thread_id",
    "uuid",
  ]);

  function diagnosticUsage() {
    if (!awaitingFinal) {
      return settledDiagnostic;
    }
    const sum = { ...closed };
    mergeUsageIntoAccumulator(sum, querySubtotal(calls.values()));
    const known = toNormalizedUsage(sum);
    return known && { ...known, usageReport: { state: "unavailable" as const } };
  }

  function observe(parsed: Record<string, unknown>, usage: CliUsage | undefined, emitUsage = true) {
    if (["turn.started", "turn.completed", "turn.failed"].includes(String(parsed.type))) {
      nativeTurns = true;
    }
    if (parsed.type === "turn.started") {
      nativeCompletion = undefined;
      queryContext = undefined;
    }
    const cumulativeQueries = claude || nativeTurns;
    const terminal =
      parsed.type === "result" || parsed.type === "turn.completed" || parsed.type === "turn.failed";
    if (
      parsed.type === "result" &&
      Object.entries(parsed).every(
        ([key, value]) => key === "type" || (identityFields.has(key) && typeof value === "string"),
      )
    ) {
      return usage;
    }
    if (claude && isClaudeSubagentRecord(parsed)) {
      const next = readCliUsage(parsed);
      if (next) {
        params.onUsage?.(next, false);
      }
      return usage;
    }

    if (terminal) {
      const {
        complete,
        known: report,
        normalized,
        supplied,
        positive,
      } = readCliUsageMeasurement(parsed);
      if (!cumulativeQueries && hasClosedQuery && !supplied) {
        return usage;
      }
      const refinement =
        nativeTurns && parsed.type === "result" && !awaitingFinal ? nativeCompletion : undefined;
      if (refinement && (!supplied || (!complete && refinement.complete))) {
        return usage;
      }
      if (refinement) {
        closed = { ...refinement.prior };
        missingClosedUsage = refinement.priorMissing;
        hasClosedQuery = refinement.priorHadQuery;
      } else if (nativeTurns) {
        nativeCompletion = {
          prior: { ...closed },
          priorMissing: missingClosedUsage,
          priorHadQuery: hasClosedQuery,
          complete: false,
        };
      }
      if (!cumulativeQueries) {
        closed = createUsageAccumulator();
        missingClosedUsage = false;
        hasClosedQuery = false;
      }
      const nativeComplete =
        parsed.openclaw_source_reply === true &&
        !supplied &&
        calls.size > 0 &&
        !calls.has(undefined) &&
        [...calls.values()].every((call) => call.final);
      const measurements = refinement?.known
        ? [{ known: refinement.known, final: refinement.complete }]
        : calls.values();
      const measurement =
        complete && report
          ? retainMeasuredBuckets(report, normalized, measurements)
          : querySubtotal(measurements, report);
      if (nativeCompletion) {
        nativeCompletion.known = measurement;
        nativeCompletion.complete = complete;
      }
      mergeUsageIntoAccumulator(closed, measurement);
      missingClosedUsage ||= !complete && !nativeComplete;
      awaitingFinal = parsed.openclaw_interim_result === true;
      const combined =
        hasClosedQuery || !complete ? (toNormalizedUsage(closed) ?? measurement) : measurement;
      const hasPositiveTokens = [
        combined?.total,
        ...USAGE_COST_COMPONENTS.map((key) => combined?.[key]),
      ].some((count) => (count ?? 0) > 0);
      settledDiagnostic =
        combined &&
        (missingClosedUsage
          ? { ...combined, usageReport: { state: "unavailable" } }
          : !claude || !hasPositiveTokens
            ? { ...combined, usageReport: { state: "available" } }
            : combined);
      hasClosedQuery = true;
      calls.clear();
      streamId = undefined;
      if (!gemini) {
        queryContext = undefined;
      }
      const observed = diagnosticUsage() ?? report;
      const observation = cumulativeQueries ? observed : readCliUsage(parsed);
      if (observation && emitUsage) {
        params.onUsage?.(observation, cumulativeQueries && !awaitingFinal);
      }
      return nativeTurns
        ? usage
        : gemini && queryContext
          ? queryContext
          : !claude
            ? (positive ?? usage)
            : !usage && !awaitingFinal
              ? positive
              : usage;
    }

    const next = readCliUsage(parsed);
    if (next) {
      params.onUsage?.(next, false);
    }
    if (!claude) {
      let fallbackContext = usage;
      const measured = gemini ? readCliUsageMeasurement(parsed) : undefined;
      const sample =
        next ??
        (measured?.complete && measured.known
          ? { ...measured.known, total: measured.known.total ?? 0 }
          : undefined);
      if (
        sample ||
        [
          "assistant",
          "message",
          "tool_use",
          "stream_event",
          "turn.started",
          "item.started",
          "item.updated",
          "item.completed",
        ].includes(String(parsed.type))
      ) {
        if (gemini && hasClosedQuery) {
          queryContext = undefined;
          fallbackContext = undefined;
        }
        awaitingFinal = true;
        nativeCompletion = undefined;
        if (!cumulativeQueries) {
          hasClosedQuery = false;
        }
        if (sample) {
          calls.set(undefined, { known: sample, final: false });
          if (gemini) {
            queryContext = sample;
          }
        }
      }
      return parsed.type === "turn.started" ? undefined : (sample ?? fallbackContext);
    }
    const evt = parsed.type === "stream_event" && isRecord(parsed.event) ? parsed.event : undefined;
    const start = evt?.type === "message_start";
    const message = start ? evt.message : parsed.type === "assistant" ? parsed.message : undefined;
    if (evt?.type === "message_stop") {
      streamId = undefined;
    }
    const id = isRecord(message) && typeof message.id === "string" ? message.id : undefined;
    if (start) {
      streamId = isRecord(message) && message.model !== "<synthetic>" ? id : undefined;
    }
    const delta = evt?.type === "message_delta" && streamId !== undefined && isRecord(evt.usage);
    if (!delta && (!isRecord(message) || message.model === "<synthetic>")) {
      return usage;
    }
    awaitingFinal = true;
    const key = delta ? streamId : id;
    const call = calls.get(key) ?? { final: false };
    calls.set(key, call);
    if (budget?.exhausted && boundCliStreamIds(calls)) {
      missingClosedUsage = true;
    }
    const patch = delta ? evt.usage : isRecord(message) ? message.usage : undefined;
    if (isRecord(patch) && (delta || !call.refinedByDelta)) {
      const rawPatch: UsageLike = patch;
      const provisional = start || (isRecord(message) && message.stop_reason === null);
      if (!provisional || !call.final) {
        call.raw = refineMeasurement(call.raw, rawPatch);
        const measurement = measureCliUsage(call.raw);
        call.known = measurement.known;
        call.final =
          !provisional &&
          measurement.complete &&
          (call.final ||
            isCliTokenCount(readCliOutputCount(rawPatch)) ||
            isCliTokenCount(readCliTotalCount(rawPatch)));
        call.refinedByDelta = delta && call.final;
        const context = measurement.positive;
        const tokens = deriveSessionTotalTokens({ lastCallUsage: context });
        if (context && tokens !== undefined) {
          params.onContextTokens?.(tokens);
          queryContext = context;
          return context;
        }
      }
    }
    return usage;
  }
  function observeCustomResult(resultUsage: CliUsage | undefined, fallback: CliUsage | undefined) {
    const context = queryContext;
    const observed = observe(
      { type: "result", usage: resultUsage },
      fallback,
      claude || nativeTurns,
    );
    return nativeTurns ? observed : (context ?? resultUsage ?? fallback);
  }

  return {
    observe,
    observeCustomResult,
    diagnosticUsage,
    ownsCustomUsage: () => claude || nativeTurns,
  };
}
