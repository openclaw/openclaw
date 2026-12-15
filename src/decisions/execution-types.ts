import type { ModelDecisionCapabilities } from "@openclaw/model-catalog-core/model-catalog-types";
import type { DecisionEntry, DecisionReasoning } from "./input-types.js";

export type PrepareDecisionState = (
  limits: ModelDecisionCapabilities["limits"] | undefined,
  signal: AbortSignal,
) => Promise<DecisionEntry | undefined>;

// Only core assistance may skip an incompatible profile. SDK priority affects
// scheduling, never whether a caller sees its profile error.
export type DecisionPreparation = {
  readonly prepareState?: PrepareDecisionState;
  readonly onProfileRejection?: "unavailable";
};

export type DecisionExecutionLifetime = {
  readonly signal: AbortSignal;
  readonly deadlineMonotonicMs: number;
};

export type DecisionExecutionContext = DecisionExecutionLifetime & {
  readonly isAdmissible: () => boolean;
};

export type DecisionEvaluateOptions = {
  readonly agentId?: string;
  readonly purpose: string;
  readonly priority?: "requested" | "optional";
  readonly rubricVersion: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly assertCurrent?: () => void;
};

export type DecisionEvaluateOptionsV2 = DecisionEvaluateOptions & {
  readonly reasoning?: DecisionReasoning | undefined;
};
