import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentTerminalSnapshot } from "./agent-terminal-snapshot.js";
import type { RateLimitAccountResets } from "./auth-profiles/usage-state.js";
import type { FailoverError } from "./failover/error.js";
import type { FailoverReason } from "./failover/signal.js";

export const MODEL_FALLBACK_SKIPPED_CODE = "MODEL_FALLBACK_SKIPPED";
export const PROVIDER_REFUSAL_FAILOVER_CODE = "PROVIDER_REFUSAL";
export const OPENAI_CYBER_REFUSAL_FAILOVER_CODE = "OPENAI_CYBER_POLICY_REFUSAL";
export const PROVIDER_REFUSAL_FAILOVER_LABEL = "provider safety filter declined";
export const HARNESS_TOOL_POLICY_FAILOVER_LABEL =
  "the harness cannot enforce this chat's tool restrictions";

/** Codes of a replay-safe safety refusal; OpenAI cyber keeps its published code. */
export function isProviderRefusalFailoverCode(code: string | undefined): boolean {
  return code === PROVIDER_REFUSAL_FAILOVER_CODE || code === OPENAI_CYBER_REFUSAL_FAILOVER_CODE;
}

export type ModelCandidate = ProviderModelRef;

/** A safety refusal, or a later turn starting on the fallback that answered one. */
export function isProviderRefusalFallbackAttempt(attempt: {
  code?: string;
  error?: string;
}): boolean {
  return (
    isProviderRefusalFailoverCode(attempt.code) ||
    (attempt.code === MODEL_FALLBACK_SKIPPED_CODE &&
      attempt.error?.includes(PROVIDER_REFUSAL_FAILOVER_LABEL) === true)
  );
}

export type ModelFallbackAvailability =
  | { kind: "active"; models: string[]; source: "explicit" | "inherited" }
  | { kind: "none_configured"; source: "explicit" | "inherited" }
  | { kind: "disabled_by_model_override" }
  | { kind: "disabled_by_model_selection_lock" };

export type ModelFallbackRouteOrigin = "requested" | "configured-fallback" | "configured-primary";
export type ModelFallbackRouteResolution = "raw" | "resolved";

export type ModelFallbackCandidate = ModelCandidate & {
  routeOrigin: ModelFallbackRouteOrigin;
  routeResolution: ModelFallbackRouteResolution;
  configuredFallbackProfileId?: string;
};

export type FallbackAttempt = ModelCandidate & {
  error: string;
  errorIsProviderDiagnostic?: true;
  timeout?: FailoverError["timeout"];
  cliTimeout?: FailoverError["cliTimeout"];
  rateLimitRetriesExhausted?: number;
  rateLimitResetAt?: number;
  rateLimitAccounts?: RateLimitAccountResets;
  reason?: FailoverReason;
  reasonLabel?: string;
  authMode?: string;
  authProfileReason?: "expired";
  status?: number;
  code?: string;
};

export type ModelFallbackAttemptProvenance = {
  requestedProvider: string;
  requestedModel: string;
  stage: "initial" | "fallback";
  selectionChanged?: boolean;
  fallbackReason?: FailoverReason;
  /** Bounded display explanation for a known non-provider fallback cause. */
  fallbackReasonLabel?: string;
  /** The previous candidate was passed over because of a provider safety refusal. */
  fallbackAfterRefusal?: true;
};

export type ModelFallbackResultClassification =
  | {
      agentTerminal?: AgentTerminalSnapshot;
      message: string;
      reason?: FailoverReason;
      status?: number;
      code?: string;
      rawError?: string;
      rateLimitRetriesExhausted?: number;
      rateLimitResetAt?: number;
      preserveResultOnExhaustion?: boolean;
      preserveResultPriority?: number;
    }
  | { error: unknown }
  | null
  | undefined;
