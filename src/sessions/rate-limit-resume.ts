import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
/**
 * Automatic resume after a provider rate limit.
 *
 * When a turn fails on `rate_limit` with no eligible auth profile left, the session keeps one
 * private record (`SessionEntry.rateLimitResume`) due at the soonest cooldown expiry. The Gateway
 * re-admits the interrupted turn through restart-resume admission at that time. The record lives
 * on the session entry so it is atomic with the session, dies with a reset or archive, and needs
 * no table of its own.
 */
import { resolveRestartResumeScope } from "../config/sessions/session-restart-resume-scope.js";
import type { QueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.codec.js";

/** A reset further out than this (a weekly or monthly plan window plus slack) is not worth waiting for. */
export const RATE_LIMIT_RESUME_MAX_HORIZON_MS = 35 * 24 * 60 * 60 * 1000;

export type RateLimitResumeRecord = {
  /** Earliest cooldown expiry (epoch ms) at which a blocked profile recovers. */
  dueAtMs: number;
  /** Run that hit the limit: the original turn this record is bounded to. */
  turnId: string;
  /** Interrupted turn requester; revalidated before the replacement turn is admitted. */
  operatorSource?: QueuedOperatorRecoverySource;
  /** Supervisor restart scope of the Gateway that wrote the record; another scope never resumes it. */
  scope?: string;
  /** Epoch ms the record was written; a Stop or abort cutoff after it retires the resume. */
  recordedAtMs?: number;
  /** Set once handed to restart-resume admission; the tombstone never reschedules. */
  attempted?: true;
};

type Target = { agentId: string; sessionKey: string; storePath: string; env?: NodeJS.ProcessEnv };

export type RateLimitResumePlan =
  | { action: "write"; record: RateLimitResumeRecord }
  | {
      action: "skip";
      reason: "no-reset" | "past" | "too-far" | "already-attempted";
    };

/**
 * Pure planner. `resetAtMs` is the soonest cooldown expiry across the profiles that blocked
 * the turn (a user pin's own expiry when pinned). A later failure of the same turn lowers
 * `dueAtMs` to the minimum; an attempted turn never reschedules.
 */
export function planRateLimitResume(params: {
  existing?: RateLimitResumeRecord;
  turnId: string;
  resetAtMs: number | null | undefined;
  nowMs: number;
  operatorSource?: QueuedOperatorRecoverySource;
}): RateLimitResumePlan {
  const { existing, turnId, resetAtMs, nowMs } = params;
  // The tombstone stays until a user message, model/account change or reset removes it, so the
  // resumed run (which has its own run id) cannot schedule another resume of the same turn.
  if (existing?.attempted) {
    return { action: "skip", reason: "already-attempted" };
  }
  if (typeof resetAtMs !== "number" || !Number.isFinite(resetAtMs)) {
    return { action: "skip", reason: "no-reset" };
  }
  if (resetAtMs <= nowMs) {
    return { action: "skip", reason: "past" };
  }
  if (resetAtMs - nowMs > RATE_LIMIT_RESUME_MAX_HORIZON_MS) {
    return { action: "skip", reason: "too-far" };
  }
  const sameTurn = existing && !existing.attempted && existing.turnId === turnId;
  return {
    action: "write",
    record: {
      dueAtMs: sameTurn ? Math.min(existing.dueAtMs, resetAtMs) : resetAtMs,
      turnId,
      ...(resolveRestartResumeScope() ? { scope: resolveRestartResumeScope() } : {}),
      recordedAtMs: nowMs,
      ...((params.operatorSource ?? (sameTurn ? existing.operatorSource : undefined))
        ? { operatorSource: params.operatorSource ?? existing?.operatorSource }
        : {}),
    },
  };
}

/**
 * Work the supervisor ended on purpose (a new restart scope) never resumes, exactly like the
 * restart-resume markers this record sits beside.
 */
export function isRateLimitResumeOutOfScope(
  record: Pick<RateLimitResumeRecord, "scope">,
  scope = resolveRestartResumeScope(),
): boolean {
  return record.scope !== scope;
}

/** Persist the planned record; resolves to the stored `dueAtMs`, or undefined when none was written. */
export async function recordRateLimitResume(
  target: Target,
  params: {
    turnId: string;
    resetAtMs: number | null | undefined;
    operatorSource?: QueuedOperatorRecoverySource;
    nowMs?: number;
  },
): Promise<RateLimitResumeRecord | undefined> {
  let written: RateLimitResumeRecord | undefined;
  await patchSessionEntryCore(
    target,
    (current) => {
      const plan = planRateLimitResume({
        existing: current.rateLimitResume,
        turnId: params.turnId,
        resetAtMs: params.resetAtMs,
        nowMs: params.nowMs ?? Date.now(),
        operatorSource: params.operatorSource,
      });
      if (plan.action === "skip") {
        return null;
      }
      written = plan.record;
      return { rateLimitResume: plan.record };
    },
    { skipMaintenance: true },
  );
  return written;
}

/** Delete the record, whether pending or an attempted tombstone. Returns true when one existed. */
export async function cancelRateLimitResume(target: Target): Promise<boolean> {
  let cancelled = false;
  await patchSessionEntryCore(
    target,
    (current) => {
      if (!current.rateLimitResume) {
        return null;
      }
      cancelled = true;
      return { rateLimitResume: undefined };
    },
    { skipMaintenance: true },
  );
  return cancelled;
}

/**
 * Claim a due record for firing: marks it attempted (the loop guard) in one write and returns
 * the claimed record. Returns undefined when it is gone, not yet due, or already attempted.
 */
export async function claimRateLimitResume(
  target: Target,
  nowMs: number,
): Promise<{ record: RateLimitResumeRecord; sessionId: string } | undefined> {
  let claimed: { record: RateLimitResumeRecord; sessionId: string } | undefined;
  await patchSessionEntryCore(
    target,
    (current) => {
      const record = current.rateLimitResume;
      if (!record || record.attempted || record.dueAtMs > nowMs) {
        return null;
      }
      claimed = { record, sessionId: current.sessionId };
      // The tombstone keeps no requester authority evidence.
      return {
        rateLimitResume: { dueAtMs: record.dueAtMs, turnId: record.turnId, attempted: true },
      };
    },
    { skipMaintenance: true },
  );
  return claimed;
}
