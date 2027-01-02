import type { Turn } from "openai/resources/beta/agents/sessions/turns";
import { makeZeroUsageSnapshot } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  normalizeUsage,
  type AgentHarnessAttemptParamsV2,
  type NormalizedUsage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { calculateCost, type AssistantMessage } from "openclaw/plugin-sdk/llm";

export function aggregateAgentsApiUsage(
  model: AgentHarnessAttemptParamsV2["model"],
  turns: readonly Turn[],
  streamed?: ReadonlyMap<string, NormalizedUsage>,
): {
  usage: NormalizedUsage;
  assistantUsage: AssistantMessage["usage"];
  contributions: Map<string, NormalizedUsage>;
} {
  // Reconnects may replay a turn. Prefer its latest saved counters, but
  // keep a streamed receipt until a saved measurement actually arrives.
  const contributions = new Map(streamed);
  for (const turn of turns) {
    const normalized = normalizeUsage(turn.usage);
    if (normalized) {
      contributions.set(turn.id, normalized);
    }
  }
  const usage = makeAgentsApiZeroUsage();
  let unmeasured = 0;
  let reasoningTokens: number | undefined;
  for (const normalized of contributions.values()) {
    // Agents API streams may omit input details. Capture that gap while
    // zero and omission are still distinct, before forming numeric usage.
    if (normalized.cacheRead === undefined) {
      unmeasured += (normalized.input ?? 0) + (normalized.cacheWrite ?? 0);
    }
    usage.input += normalized.input ?? 0;
    usage.output += normalized.output ?? 0;
    usage.cacheRead += normalized.cacheRead ?? 0;
    usage.cacheWrite += normalized.cacheWrite ?? 0;
    usage.totalTokens +=
      normalized.total ??
      (normalized.input ?? 0) +
        (normalized.output ?? 0) +
        (normalized.cacheRead ?? 0) +
        (normalized.cacheWrite ?? 0);
    if (normalized.reasoningTokens !== undefined) {
      reasoningTokens = (reasoningTokens ?? 0) + normalized.reasoningTokens;
    }
  }
  if (contributions.size) {
    usage.usageReport = { state: "available" };
    if (unmeasured > 0) {
      usage.cacheTelemetry = { state: "unavailable" };
      if (unmeasured < usage.input + usage.cacheRead + usage.cacheWrite) {
        usage.cacheUnmeasuredInput = unmeasured;
      }
    }
    calculateCost(model, usage);
  }
  return {
    usage: {
      ...normalizeUsage(usage),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    },
    assistantUsage: usage,
    contributions,
  };
}

export function makeAgentsApiZeroUsage(): AssistantMessage["usage"] {
  return {
    ...makeZeroUsageSnapshot(),
    usageReport: { state: "unavailable" },
    contextUsage: { state: "unavailable" },
  };
}
