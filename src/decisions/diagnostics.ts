import { createHash } from "node:crypto";
import { createFixedWindowBudget } from "../infra/fixed-window-rate-limit.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { DecisionEvaluateOptions } from "./execution-types.js";
import type { DecisionOutcome } from "./host-outcomes.js";

const log = createSubsystemLogger("decisions");
const warnings = createFixedWindowBudget({ maxRequests: 1, windowMs: 60_000 });

export type DecisionEvaluationFacts = {
  dispatched: boolean;
  questionCount?: number;
  jsonInputBytes?: number;
};

export function decisionDebugEnabled(): boolean {
  return log.isEnabled("debug");
}

export function logDecisionToolPrefilter(params: {
  effect: "proposed" | "retained" | "skipped" | "unavailable" | "applied" | "restored";
  modelFacingToolsBefore?: number;
  modelFacingToolsAfter?: number;
}) {
  if (decisionDebugEnabled()) {
    log.debug("Decision tool prefilter observed", params);
  }
}

const reference = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);

export function logDecisionEvaluation(params: {
  options: DecisionEvaluateOptions;
  providerId?: string;
  model?: string;
  facts: DecisionEvaluationFacts;
  started: number;
  outcome?: DecisionOutcome | import("./host-outcomes.js").DecisionOutcomeV2;
}): void {
  const { options, facts, outcome } = params;
  if (
    outcome?.status === "unavailable" &&
    outcome.reason === "unsupported-input" &&
    log.isEnabled("warn") &&
    warnings.consume().allowed
  ) {
    log.warn("Decision input was rejected; the caller retains its fallback policy.");
  }
  if (!decisionDebugEnabled()) {
    return;
  }
  log.debug("Decision evaluation completed", {
    purposeRef: reference(options.purpose),
    ...(params.providerId ? { providerRef: reference(params.providerId) } : {}),
    ...(params.model ? { modelRef: reference(params.model) } : {}),
    questionCount: facts.questionCount,
    jsonInputBytes: facts.jsonInputBytes,
    providerDispatched: facts.dispatched,
    status: outcome?.status ?? "rejected",
    ...(outcome?.status === "unavailable" ? { reason: outcome.reason } : {}),
    ...(outcome?.status === "ok"
      ? {
          actualInputTokens: outcome.result.usage?.inputTokens ?? null,
          actualOutputTokens: outcome.result.usage?.outputTokens ?? null,
        }
      : {}),
    latencyMs: Math.max(0, performance.now() - params.started),
    callerEffect: "not-observed",
  });
}
