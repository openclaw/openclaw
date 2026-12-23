import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { markFallbackCandidateSkipped } from "../fallback-skip-cache.js";
import {
  OPENAI_CYBER_REFUSAL_FAILOVER_CODE,
  type FallbackAttempt,
} from "../model-fallback.types.js";
import type { ModelRef } from "../model-ref-shared.js";
import { hasCommittedOutboundDeliveryEvidence } from "./delivery-evidence.js";
import { hasVisibleAgentPayload } from "./message-visibility.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult } from "./types.js";

export const EMBEDDED_CYBER_FAILOVER_TRIGGER_CODE = OPENAI_CYBER_REFUSAL_FAILOVER_CODE;

export type EmbeddedCyberFailoverConfig = {
  mode: "auto" | "off";
  cooloffMs: number;
};

const DEFAULT_EMBEDDED_CYBER_FAILOVER: EmbeddedCyberFailoverConfig = {
  mode: "auto",
  cooloffMs: 600_000,
};

export function resolveEmbeddedCyberFailoverConfig(
  cfg: OpenClawConfig | undefined,
): EmbeddedCyberFailoverConfig {
  const configured = cfg?.agents?.defaults?.embeddedAgent?.cyberFailover;
  return {
    mode: configured?.mode ?? DEFAULT_EMBEDDED_CYBER_FAILOVER.mode,
    cooloffMs: configured?.cooloffMs ?? DEFAULT_EMBEDDED_CYBER_FAILOVER.cooloffMs,
  };
}

const NON_FAILOVER_REFUSAL_CATEGORIES = new Set([
  "misalignment",
  "reasoning_extraction",
  "refusal",
]);

export function isFailoverProviderRefusal(refusal: EmbeddedAgentMeta["providerRefusal"]): boolean {
  return refusal !== undefined && !NON_FAILOVER_REFUSAL_CATEGORIES.has(refusal.category ?? "");
}

function readReplaySafeEmbeddedRefusal(result: EmbeddedAgentRunResult) {
  return result.meta.agentMeta?.agentHarnessId === "openclaw" && result.meta.replayInvalid !== true
    ? result.meta.agentMeta.providerRefusal
    : undefined;
}

export function isReplaySafeEmbeddedOpenAiCyberRefusal(params: {
  provider: string;
  result: EmbeddedAgentRunResult;
}): boolean {
  const refusal = readReplaySafeEmbeddedRefusal(params.result);
  return (
    params.provider === "openai" && refusal?.provider === "openai" && refusal.category === "cyber"
  );
}

export function isReplaySafeEmbeddedProviderRefusal(result: EmbeddedAgentRunResult): boolean {
  return isFailoverProviderRefusal(readReplaySafeEmbeddedRefusal(result));
}

export function isEmbeddedCyberFailoverTargetUsable(result: EmbeddedAgentRunResult): boolean {
  const hasErrorPayload = (result.payloads ?? []).some((payload) => payload.isError === true);
  return (
    result.meta.aborted !== true &&
    result.meta.error === undefined &&
    result.meta.agentMeta?.providerRefusal === undefined &&
    (!hasErrorPayload ||
      hasVisibleAgentPayload(result, {
        includeErrorPayloads: false,
        includeReasoningPayloads: false,
      }))
  );
}

export function didEmbeddedCyberFailoverTargetCommitWork(result: EmbeddedAgentRunResult): boolean {
  return result.meta.replayInvalid === true || hasCommittedOutboundDeliveryEvidence(result);
}

export function recordEmbeddedCyberFailoverTargetUnavailable(params: {
  sessionId: string;
  target: ModelRef;
  authScope?: string;
  attempts: readonly FallbackAttempt[];
  cooloffMs: number;
}): void {
  const authFailure = params.attempts.findLast(
    (attempt) => attempt.reason === "auth" || attempt.reason === "auth_permanent",
  );
  if (!authFailure) {
    return;
  }
  markFallbackCandidateSkipped({
    sessionId: params.sessionId,
    provider: params.target.provider,
    model: params.target.model,
    authScope: params.authScope,
    reason: authFailure.reason ?? "auth",
    ttlMs: params.cooloffMs,
  });
}
