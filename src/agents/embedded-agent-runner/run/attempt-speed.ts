import type { Model } from "../../../llm/types.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agent-runtime-id.js";
import { resolveUltrafastFallback } from "../../model-fast-mode.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

/** Resolve only this dispatch; the session's saved speed survives a route change. */
export function resolveAttemptSpeed(
  attempt: EmbeddedRunAttemptParams,
  model: Model,
  params: Record<string, unknown>,
) {
  const fallback =
    attempt.fastMode === "ultrafast"
      ? resolveUltrafastFallback({
          config: attempt.config,
          model,
          runtimeId: OPENCLAW_AGENT_RUNTIME_ID,
          params,
          authMode: attempt.runtimePlan?.auth.selectedAuthMode,
        })
      : undefined;
  return { fallback, params: fallback ? { ...params, fastMode: fallback === "fast" } : params };
}
