import { resolveSettledSessionGoalTokens } from "../../config/sessions/goals-transitions.js";
import { classifyAgentRunTerminalOutcome } from "../agent-run-terminal-outcome.js";
import { readCliExitUsage } from "../cli-runner/exit-usage.js";
import { resolveRunEntryTerminalOutcome } from "./run-entry-terminal.js";
import type { EmbeddedAgentRunResult } from "./types.js";

export type RunEntryGoalUsage = { goalTokens?: number; goalUsageUnavailable?: true };

export function observeCandidateGoalUsage(
  target: RunEntryGoalUsage,
  candidate: {
    runtime: string;
    cli: boolean;
    meta?: EmbeddedAgentRunResult["meta"];
    meteredWorkStarted?: boolean;
    error?: unknown;
  },
) {
  if (target.goalUsageUnavailable || (!candidate.cli && candidate.runtime !== "openclaw")) {
    return;
  }
  const meta = candidate.meta;
  const tokens = resolveSettledSessionGoalTokens(
    candidate.cli
      ? (meta?.agentMeta?.diagnosticUsage ?? readCliExitUsage(candidate.error))
      : meta?.agentMeta?.usage,
  );
  if (tokens !== undefined) {
    target.goalTokens = (target.goalTokens ?? 0) + tokens;
  } else if (
    meta?.providerStarted !== false &&
    (candidate.meteredWorkStarted ||
      meta?.providerStarted === true ||
      (meta &&
        classifyAgentRunTerminalOutcome(
          resolveRunEntryTerminalOutcome({ result: { meta }, fallbackExhausted: false }),
        ) === "success"))
  ) {
    delete target.goalTokens;
    target.goalUsageUnavailable = true;
  }
}

export function hasRunEntryGoalUsage(usage: RunEntryGoalUsage) {
  return usage.goalTokens !== undefined || usage.goalUsageUnavailable === true;
}
