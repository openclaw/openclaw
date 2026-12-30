import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import {
  asFiniteNumber,
  asNonNegativeFiniteNumber as readReportedCount,
} from "@openclaw/normalization-core/number-coercion";
import type OpenAI from "openai";
import type { AssistantMessage, StopReason, StreamOptions, Usage } from "../types.js";
import { resolveOpenAICacheSplit } from "./openai-cache-split.js";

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
  const { cacheRead, cacheWrite, cacheTelemetry } = resolveOpenAICacheSplit({
    read: usage.input_tokens_details?.cached_tokens,
    write: usage.input_tokens_details?.cache_write_tokens,
    prompt: usage.input_tokens,
  });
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
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(cacheTelemetry ? { cacheTelemetry } : {}),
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

export function applyResponsesCacheWritePricing(
  usage: Usage,
  reported: ResponsesTerminalUsagePayload | undefined | null,
  promptCacheTtl?: StreamOptions["promptCacheTtl"],
): void {
  if (usage.cacheWrite === 0) {
    return;
  }
  const details = reported?.input_tokens_details?.cache_write_tokens_details;
  const rawShort = details?.ttl_30m_tokens;
  const rawLong = details?.ttl_12h_tokens;
  const shortWrites = rawShort == null ? 0 : readReportedCount(rawShort);
  const longWrites = rawLong == null ? 0 : readReportedCount(rawLong);
  const extendedWrites =
    (rawShort != null || rawLong != null) &&
    shortWrites !== undefined &&
    longWrites !== undefined &&
    shortWrites + longWrites === usage.cacheWrite
      ? longWrites
      : promptCacheTtl === "12h"
        ? usage.cacheWrite
        : 0;
  const extendedCost = usage.cost.cacheWrite * (extendedWrites / usage.cacheWrite);
  usage.cost.cacheWrite += extendedCost;
  usage.cost.total += extendedCost;
}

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
