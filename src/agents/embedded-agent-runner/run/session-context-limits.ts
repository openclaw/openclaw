import type { SessionModelContextLimits } from "../../../config/sessions/session-history-read.types.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const HISTORY_GUARD_BYTES = 16 * 1024 * 1024;

export function resolveEmbeddedSessionContextLimits(
  params: Pick<EmbeddedRunAttemptParams, "contextTokenBudget" | "operation"> &
    Partial<Pick<EmbeddedRunAttemptParams, "provider" | "modelId" | "contextEngine">>,
): SessionModelContextLimits {
  if (params.operation === "settled-tool-finalization") {
    return {
      maxBytes: Math.min(
        HISTORY_GUARD_BYTES,
        Math.max(1024, (params.contextTokenBudget ?? 128_000) * 8),
      ),
      maxEvents: 10_000,
      toolResultOverflow: "omit",
    };
  }
  return {
    maxBytes: HISTORY_GUARD_BYTES,
    maxEvents: 10_000,
    ...(params.provider &&
    params.modelId &&
    (!params.contextEngine || params.contextEngine.info.id === "legacy")
      ? { handoffRoute: `${params.provider}/${params.modelId}` }
      : {}),
  };
}
