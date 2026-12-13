/**
 * Canonical mapping for terminal OpenAI Responses events.
 *
 * `response.completed`, `response.incomplete`, and `response.failed` are terminal and can carry
 * usage, so every Responses path finalizes through the helpers here. Keeping one owner prevents
 * package and managed transports from drifting on token buckets, service-tier pricing, or future
 * terminal-event semantics.
 */
import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import {
  asFiniteNumber,
  asNonNegativeFiniteNumber as readReportedCount,
} from "@openclaw/normalization-core/number-coercion";
import type OpenAI from "openai";
import type { AssistantMessage, StopReason, StreamOptions, Usage } from "../types.js";

/** A known output ceiling can resume sampling after admitted tools have settled. */
export function isResponsesOutputLimitToolCallError(
  message: Pick<AssistantMessage, "stopReason" | "errorCode" | "diagnostics">,
): boolean {
  return (
    message.stopReason === "error" &&
    message.errorCode === "incomplete_tool_call" &&
    !isProviderRefusalAssistantError(message) &&
    message.diagnostics?.some(
      ({ type, details }) =>
        type === "openai_responses_terminal" &&
        details?.eventType === "response.incomplete" &&
        details.stopReason === "length" &&
        details.incompleteReason === "max_output_tokens",
    ) === true
  );
}

/** Terminal usage payload, modeled structurally so untyped callers can pass raw records. */
export type ResponsesTerminalUsagePayload = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  input_tokens_details?: {
    cached_tokens?: number | null;
    cache_write_tokens?: number | null;
    cache_write_tokens_details?: {
      ttl_30m_tokens?: number | null;
      ttl_12h_tokens?: number | null;
    } | null;
  } | null;
  output_tokens_details?: { reasoning_tokens?: number | null } | null;
};

function readCount(value: number | null | undefined): number {
  return readReportedCount(value) ?? 0;
}

/**
 * Split a terminal usage payload into the priced buckets.
 *
 * OpenAI includes cache reads and writes in `input_tokens`, so both are subtracted out of the
 * billable input bucket. `total_tokens` comes from the payload, but never below the sum of the
 * split buckets: proxies routinely omit it (reporting 0 would understate the turn), and a payload
 * whose `cached_tokens` exceeds `input_tokens` clamps the input bucket, leaving the reported total
 * short of what the buckets actually price.
 */
export function mapResponsesTerminalUsage(
  usage: ResponsesTerminalUsagePayload | undefined | null,
):
  | Pick<
      Usage,
      | "input"
      | "output"
      | "cacheRead"
      | "cacheWrite"
      | "cacheTelemetry"
      | "contextUsage"
      | "totalTokens"
    >
  | undefined {
  if (!usage) {
    return undefined;
  }
  const reportedCacheRead = readReportedCount(usage.input_tokens_details?.cached_tokens);
  const cacheRead = reportedCacheRead ?? 0;
  const cacheWrite = readCount(usage.input_tokens_details?.cache_write_tokens);
  const input = Math.max(0, readCount(usage.input_tokens) - cacheRead - cacheWrite);
  const output = readCount(usage.output_tokens);
  const bucketTotal = input + output + cacheRead + cacheWrite;
  const totalTokens = Math.max(bucketTotal, readCount(usage.total_tokens));
  const reportedInput = readReportedCount(usage.input_tokens);
  const reportedOutput = readReportedCount(usage.output_tokens);
  const reportedTotal = readReportedCount(usage.total_tokens);
  const hasCoherentContext =
    reportedInput !== undefined &&
    (reportedOutput !== undefined ||
      (reportedTotal !== undefined && reportedTotal >= reportedInput)) &&
    cacheRead + cacheWrite <= reportedInput;
  // A split larger than the reported prompt keeps its billed buckets but does not measure reuse.
  const splitExceedsPrompt = reportedInput !== undefined && cacheRead + cacheWrite > reportedInput;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    // A write does not show that nothing was read; only a reported read count measures reuse.
    ...(reportedCacheRead === undefined
      ? { cacheTelemetry: { state: "unavailable" } }
      : splitExceedsPrompt
        ? {}
        : { cacheTelemetry: { state: "available" } }),
    contextUsage: hasCoherentContext
      ? {
          state: "available",
          promptTokens: reportedInput,
          totalTokens: Math.max(totalTokens, reportedInput + (reportedOutput ?? 0)),
        }
      : { state: "unavailable" },
    totalTokens,
  };
}

/** Apply lifetime pricing after base model pricing, before service-tier adjustments. */
export function applyResponsesCacheWritePricing(
  usage: Usage,
  reported: ResponsesTerminalUsagePayload | undefined | null,
  promptCacheTtl?: StreamOptions["promptCacheTtl"],
): void {
  if (usage.cacheWrite === 0) {
    return;
  }
  const details = reported?.input_tokens_details?.cache_write_tokens_details;
  const shortWrites = readReportedCount(details?.ttl_30m_tokens);
  const longWrites = readReportedCount(details?.ttl_12h_tokens);
  // Breakpoints may override the request default. Compatible endpoints without a
  // coherent split retain the request-default estimate.
  const extendedWrites =
    shortWrites !== undefined &&
    longWrites !== undefined &&
    shortWrites + longWrites === usage.cacheWrite
      ? longWrites
      : promptCacheTtl === "12h"
        ? usage.cacheWrite
        : 0;
  // Catalog prices cover 30m writes; each 12h write costs one additional unit.
  const extendedCost = usage.cost.cacheWrite * (extendedWrites / usage.cacheWrite);
  usage.cost.cacheWrite += extendedCost;
  usage.cost.total += extendedCost;
}

/** Reasoning tokens are reported by the agent path only; the package path does not track them. */
export function readResponsesReasoningTokens(
  usage: ResponsesTerminalUsagePayload | undefined | null,
): number | undefined {
  return asFiniteNumber(usage?.output_tokens_details?.reasoning_tokens);
}

function mapResponsesTerminalStopReason(
  status: OpenAI.Responses.ResponseStatus | undefined,
): StopReason {
  if (!status) {
    return "stop";
  }
  switch (status) {
    case "completed":
      return "stop";
    case "incomplete":
      return "length";
    case "failed":
    case "cancelled":
      return "error";
    // These two are wonky ...
    case "in_progress":
    case "queued":
      return "stop";
    default: {
      const exhaustive: never = status;
      throw new Error(`Unhandled stop reason: ${String(exhaustive)}`);
    }
  }
}

export function resolveResponsesTerminalStopReason(params: {
  status: OpenAI.Responses.ResponseStatus | undefined;
  terminalEventType?: "response.completed" | "response.incomplete";
  incompleteReason?: string;
  hasToolCall: boolean;
}): { stopReason: StopReason; errorMessage?: string } {
  // Compatible endpoints can omit response.status; the terminal SSE event still
  // identifies incomplete turns and must retain filtered-output protection.
  const status =
    params.status ??
    (params.terminalEventType === "response.incomplete" ? "incomplete" : undefined);
  if (status === "incomplete" && params.incompleteReason === "content_filter") {
    return { stopReason: "error", errorMessage: "Provider incomplete_reason: content_filter" };
  }
  if (status === "incomplete" && params.incompleteReason === "reasoning_deadline_exceeded") {
    return {
      stopReason: "error",
      errorMessage: "This turn reached its reasoning deadline. Start a new turn to continue.",
    };
  }
  const stopReason = mapResponsesTerminalStopReason(status);
  if (stopReason === "stop" && params.hasToolCall) {
    return { stopReason: "toolUse" };
  }
  return { stopReason };
}
