/** Projects CLI run usage onto the persisted assistant transcript record. */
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
  | "total"
  | "contextUsage"
  | "costStatus"
> &
  Pick<Usage, "modelUsage">;

/** Both transcript writers preserve the same recorded token buckets and request-time price. */
export function buildCliTranscriptCounters(
  usage?: CliTranscriptUsage,
  settledCost?: NormalizedUsage["cost"],
): Usage {
  const counters = buildUsageWithNoCost({ ...usage, totalTokens: usage?.total });
  if (usage?.cacheWrite1h) {
    counters.cacheWrite1h = usage.cacheWrite1h;
  }
  if (usage?.contextUsage) {
    counters.contextUsage = usage.contextUsage;
  }
  if (usage?.costStatus) {
    counters.costStatus = usage.costStatus;
  }
  if (usage?.modelUsage) {
    counters.modelUsage = usage.modelUsage;
  }
  if (settledCost) {
    Object.assign(counters.cost, settledCost);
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
} as const;

/**
 * Transcript counters account for the whole turn; `contextUsage` stays the latest call's
 * prompt size so context readers never size the window from a multi-call aggregate.
 */
export function resolveCliTranscriptUsage(
  lastCallUsage: CliTranscriptUsage | undefined,
  turnUsage: CliTranscriptUsage | undefined,
): CliTranscriptUsage {
  if (!lastCallUsage) {
    return CLI_TRANSCRIPT_UNAVAILABLE_USAGE;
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
