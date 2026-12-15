import type { TerminationReason } from "./types.js";

export const GRACEFUL_CANCEL_TIMEOUT_MS = 5_000;

export const ROOT_EXIT_OUTPUT_GRACE_MS = 250;

export function isTimeoutReason(reason: TerminationReason) {
  return reason === "overall-timeout" || reason === "no-output-timeout";
}
