import type { Usage } from "../llm/types.js";
import { buildUsageWithNoCost } from "./stream-message-shared.js";
import type { NormalizedUsage } from "./usage.js";

export type CliTranscriptUsage = Pick<
  NormalizedUsage,
  | "input"
  | "output"
  | "cacheRead"
  | "cacheWrite"
  | "cacheWrite1h"
  | "cacheTelemetry"
  | "cacheUnmeasuredInput"
  | "total"
  | "contextUsage"
>;

export function buildCliTranscriptCounters(usage: CliTranscriptUsage | undefined): Usage {
  const counters = buildUsageWithNoCost({
    input: usage?.input,
    output: usage?.output,
    cacheRead: usage?.cacheRead,
    cacheWrite: usage?.cacheWrite,
    totalTokens: usage?.total,
  });
  // Stored usage requires a number. A synthetic zero must not turn an
  // unmeasured prompt into a cache miss when the transcript is replayed.
  if (usage?.cacheTelemetry) {
    counters.cacheTelemetry = usage.cacheTelemetry;
    if (usage.cacheUnmeasuredInput !== undefined) {
      counters.cacheUnmeasuredInput = usage.cacheUnmeasuredInput;
    }
  } else if (usage?.cacheRead === undefined && (counters.input > 0 || counters.cacheWrite > 0)) {
    counters.cacheTelemetry = { state: "unavailable" };
  }
  if (usage?.cacheWrite1h) {
    counters.cacheWrite1h = usage.cacheWrite1h;
  }
  if (usage?.contextUsage) {
    counters.contextUsage = usage.contextUsage;
  }
  return counters;
}

const CLI_TRANSCRIPT_UNAVAILABLE_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
  contextUsage: { state: "unavailable" },
} as const satisfies CliTranscriptUsage;

export function resolveCliTranscriptUsage(
  lastCallUsage: CliTranscriptUsage | undefined,
  turnUsage: (CliTranscriptUsage & Pick<NormalizedUsage, "usageReport">) | undefined,
): CliTranscriptUsage {
  if (!lastCallUsage) {
    // A terminal total prices the turn even when there was no per-call
    // sample. The aggregate must never stand in for the prompt window.
    return turnUsage && turnUsage.usageReport?.state !== "unavailable"
      ? { ...turnUsage, contextUsage: { state: "unavailable" } }
      : CLI_TRANSCRIPT_UNAVAILABLE_USAGE;
  }
  const counters = turnUsage ?? lastCallUsage;
  if (lastCallUsage.contextUsage) {
    return { ...counters, contextUsage: lastCallUsage.contextUsage };
  }
  const promptTokens =
    (lastCallUsage.input ?? 0) + (lastCallUsage.cacheRead ?? 0) + (lastCallUsage.cacheWrite ?? 0);
  return {
    ...counters,
    contextUsage:
      promptTokens > 0
        ? {
            state: "available",
            promptTokens,
            totalTokens: promptTokens + (lastCallUsage.output ?? 0),
          }
        : { state: "unavailable" },
  };
}
