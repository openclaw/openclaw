import type { CronJob } from "./types.js";

const INVALID_CRON_SESSION_TARGET_ID_ERROR = "invalid cron sessionTarget session id";

export function isInvalidCronSessionTargetIdError(error: unknown): boolean {
  return error instanceof Error && error.message === INVALID_CRON_SESSION_TARGET_ID_ERROR;
}

export function assertSafeCronSessionTargetId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    throw new Error(INVALID_CRON_SESSION_TARGET_ID_ERROR);
  }
  if (trimmed.includes("\0")) {
    throw new Error(INVALID_CRON_SESSION_TARGET_ID_ERROR);
  }
  return trimmed;
}

export function resolveCronSessionTargetSessionKey(
  sessionTarget?: string | null,
): string | undefined {
  if (typeof sessionTarget !== "string" || !sessionTarget.startsWith("session:")) {
    return undefined;
  }
  return assertSafeCronSessionTargetId(sessionTarget.slice(8));
}

export function resolveCronContinuationSessionKey(job: {
  sessionTarget?: string | null;
}): string | undefined {
  return resolveCronSessionTargetSessionKey(job.sessionTarget);
}

export function isDetachedCronSessionTarget(sessionTarget?: string | null): boolean {
  return sessionTarget === "isolated" || sessionTarget === "current";
}

export function waitsForCronDestinationReply(
  job: Pick<CronJob, "sessionTarget" | "schedule" | "payload" | "trigger" | "pacing">,
  destination?: { lookedUp?: true },
): boolean {
  return (
    !destination?.lookedUp &&
    job.payload.kind === "agentTurn" &&
    (job.schedule.kind === "every" || job.schedule.kind === "cron") &&
    // These schedule the next run from the end of this one, so a wait would shift it.
    !job.trigger &&
    !job.pacing &&
    isDetachedCronSessionTarget(job.sessionTarget)
  );
}

export function isCronOperatorSourceParent(
  job: {
    sessionTarget?: string | null;
    sourceConversation?: { sessionKey: string };
  },
  sessionKey: string,
): boolean {
  if (job.sessionTarget === `session:${sessionKey}`) {
    return true;
  }
  return (
    isDetachedCronSessionTarget(job.sessionTarget) &&
    job.sourceConversation?.sessionKey === sessionKey
  );
}

export function resolveCronCurrentSessionTarget(params: {
  sessionTarget?: string | null;
  sessionKey?: string | null;
}): string | undefined {
  if (params.sessionTarget !== "current") {
    return params.sessionTarget ?? undefined;
  }
  const sessionKey = params.sessionKey?.trim();
  return sessionKey ? "current" : "isolated";
}

export function resolveCronDeliverySessionKey(job: {
  sessionTarget?: string | null;
  sessionKey?: string | null;
  sourceConversation?: { sessionKey: string };
}): string | undefined {
  const conversationKey = job.sourceConversation?.sessionKey.trim();
  if (conversationKey) {
    return conversationKey;
  }
  const sessionTargetKey = resolveCronSessionTargetSessionKey(job.sessionTarget);
  if (sessionTargetKey) {
    return sessionTargetKey;
  }

  return typeof job.sessionKey === "string" && job.sessionKey.trim()
    ? job.sessionKey.trim()
    : undefined;
}
