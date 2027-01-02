import type { SessionModelContextLimits } from "../../../config/sessions/session-history-read.types.js";

const HISTORY_GUARD_BYTES = 16 * 1024 * 1024;

export function resolveEmbeddedSessionContextLimits(params: {
  contextTokenBudget?: number;
  operation?: "attempt" | "settled-tool-finalization";
}): SessionModelContextLimits {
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
  return { maxBytes: HISTORY_GUARD_BYTES, maxEvents: 10_000 };
}
