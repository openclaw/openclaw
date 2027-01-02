import type { CronJobState, CronRunOutcome } from "./types.js";

type Refusal = { unsubmittedNoticeAtMs?: number };

export function readNoticeRefusal(state: CronJobState & Refusal) {
  return state.unsubmittedNoticeAtMs;
}

export function recordNoticeRefusal(
  state: CronJobState & Refusal,
  result: CronRunOutcome & Refusal,
) {
  if (result.unsubmittedNoticeAtMs !== undefined) {
    state.unsubmittedNoticeAtMs = result.unsubmittedNoticeAtMs;
  }
}

export function clearNoticeRefusal(state: Partial<CronJobState> & Refusal) {
  delete state.unsubmittedNoticeAtMs;
}
