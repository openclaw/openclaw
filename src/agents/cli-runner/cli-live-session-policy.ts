import { isHostGeneratedInputProvenance } from "../../sessions/input-provenance.js";
import { CLI_LIVE_SESSION_LIMIT_ERROR_CODE } from "../failover/error.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import type { RunCliAgentParams } from "./types.js";

export function shouldWaitForCliSlot(
  params: Pick<RunCliAgentParams, "config" | "trigger" | "inputProvenance">,
): boolean {
  return (
    params.config?.agents?.defaults?.cliLiveSessionWait === true &&
    params.trigger === "user" &&
    !isHostGeneratedInputProvenance(params.inputProvenance)
  );
}

export function isCliSlotOnlyFailure(attempts: readonly { code?: string }[]): boolean {
  return (
    attempts.some(({ code }) => code === CLI_LIVE_SESSION_LIMIT_ERROR_CODE) &&
    attempts.every(
      ({ code }) =>
        code === CLI_LIVE_SESSION_LIMIT_ERROR_CODE || code === MODEL_FALLBACK_SKIPPED_CODE,
    )
  );
}
