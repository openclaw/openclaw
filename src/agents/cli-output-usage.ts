import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliJsonlStreamingParserOptions, CliUsage } from "./cli-output-contracts.js";
import {
  isClaudeStreamJsonDialect,
  isClaudeSubagentRecord,
  readCliUsage,
  supportsCliJsonlToolEvents,
} from "./cli-output-records.js";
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

function tokenCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function outputCount(raw: UsageLike) {
  return (
    raw.output ??
    raw.outputTokens ??
    raw.output_tokens ??
    raw.completionTokens ??
    raw.completion_tokens ??
    raw.predicted_n ??
    raw.timings?.predicted_n
  );
}

function completeMeasurement(raw: UsageLike | undefined): boolean {
  if (!raw) {
    return false;
  }
  const total = raw.total ?? raw.totalTokens ?? raw.total_tokens;
  const input =
    raw.input ??
    raw.inputTokens ??
    raw.input_tokens ??
    raw.promptTokens ??
    raw.prompt_tokens ??
    raw.prompt_n ??
    raw.timings?.prompt_n;
  return total !== undefined
    ? tokenCount(total)
    : tokenCount(input) && tokenCount(outputCount(raw));
}

function measuredUsage(raw: UsageLike | undefined): NormalizedUsage | undefined {
  if (!raw) {
    return undefined;
  }
  return (
    readCliUsage({ usage: raw }) ??
    (completeMeasurement(raw)
      ? { ...normalizeUsage(raw), usageReport: { state: "available" } }
      : undefined)
  );
}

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

export function createCliUsageObserver(params: CliJsonlStreamingParserOptions) {
  const claude = isClaudeStreamJsonDialect(params);
  const closed = createUsageAccumulator();
  const calls = new Map<string | undefined, CallMeasurement>();
  let streamId: string | undefined;
  let hasClosedQuery = false;
  let missingClosedUsage = false;
  let awaitingFinal = false;
  let settledDiagnostic: NormalizedUsage | undefined;

  function diagnosticUsage() {
    if (!awaitingFinal) {
      return settledDiagnostic;
    }
    const sum = { ...closed };
    mergeUsageIntoAccumulator(sum, querySubtotal(calls.values()));
    const known = toNormalizedUsage(sum);
    return known && { ...known, usageReport: { state: "unavailable" as const } };
  }

  function observe(parsed: Record<string, unknown>, usage: CliUsage | undefined) {
    const next = readCliUsage(parsed);
    const terminal = parsed.type === "result";
    if (!claude || isClaudeSubagentRecord(parsed)) {
      if (next) {
        params.onUsage?.(next, false);
      }
      return !claude && (!supportsCliJsonlToolEvents(params) || !terminal || !usage)
        ? (next ?? usage)
        : usage;
    }

    if (terminal) {
      const candidate =
        parsed.usage ??
        parsed.stats ??
        (isRecord(parsed.message) ? parsed.message.usage : undefined);
      const raw: UsageLike | undefined = isRecord(candidate) ? candidate : undefined;
      const complete = completeMeasurement(raw);
      const nativeComplete =
        parsed.openclaw_source_reply === true &&
        !raw &&
        calls.size > 0 &&
        !calls.has(undefined) &&
        [...calls.values()].every((call) => call.final);
      const report = measuredUsage(raw);
      const measurement = complete ? report : querySubtotal(calls.values(), report);
      mergeUsageIntoAccumulator(closed, measurement);
      missingClosedUsage ||= !complete && !nativeComplete;
      awaitingFinal = parsed.openclaw_interim_result === true;
      const combined = hasClosedQuery || !complete ? toNormalizedUsage(closed) : measurement;
      settledDiagnostic =
        missingClosedUsage && combined
          ? { ...combined, usageReport: { state: "unavailable" } }
          : hasClosedQuery || usage || !next || awaitingFinal || nativeComplete
            ? combined
            : undefined;
      hasClosedQuery = true;
      calls.clear();
      streamId = undefined;
      const observed = diagnosticUsage() ?? next;
      if (observed) {
        params.onUsage?.(observed, true);
      }
      return !usage && !awaitingFinal ? next : usage;
    }

    if (next) {
      params.onUsage?.(next, false);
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
    const patch = delta ? evt.usage : isRecord(message) ? message.usage : undefined;
    if (isRecord(patch) && (delta || !call.refinedByDelta)) {
      const rawPatch: UsageLike = patch;
      const provisional = start || (isRecord(message) && message.stop_reason === null);
      if (!provisional || !call.final) {
        call.raw = refineMeasurement(call.raw, rawPatch);
        call.known = measuredUsage(call.raw);
        if (
          !provisional &&
          completeMeasurement(call.raw) &&
          (tokenCount(outputCount(rawPatch)) ||
            tokenCount(rawPatch.total ?? rawPatch.totalTokens ?? rawPatch.total_tokens))
        ) {
          call.final = true;
          call.refinedByDelta = delta;
        }
        const context = readCliUsage({ usage: call.raw });
        const tokens = deriveSessionTotalTokens({ lastCallUsage: context });
        if (context && tokens !== undefined) {
          params.onContextTokens?.(tokens);
          return context;
        }
      }
    }
    return usage;
  }
  return { observe, diagnosticUsage };
}
