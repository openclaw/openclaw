import { computeBackoff, sleepWithAbort, type BackoffPolicy } from "../../infra/backoff.js";
import {
  noteChannelTurnRetry,
  runRetryableChannelAttempt,
} from "../../infra/diagnostic-trace-propagation.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("session-init");

export class ReplySessionInitConflictError extends Error {
  constructor(sessionKey: string) {
    super(`reply session initialization conflicted for ${sessionKey}; please retry your message.`);
    this.name = "ReplySessionInitConflictError";
  }
}

const SESSION_INIT_CONFLICT_MESSAGE_RE =
  /^reply session initialization conflicted for \S+(?:; please retry your message\.)?$/u;

export function isReplySessionInitConflictError(error: unknown): boolean {
  return (
    error instanceof ReplySessionInitConflictError ||
    SESSION_INIT_CONFLICT_MESSAGE_RE.test(error instanceof Error ? error.message : String(error))
  );
}

const SESSION_INIT_CONFLICT_MAX_ATTEMPTS = 5;
const SESSION_INIT_CONFLICT_BACKOFF_POLICY = {
  initialMs: 250,
  maxMs: 4_000,
  factor: 2,
  jitter: 0.05,
} satisfies BackoffPolicy;

export async function runWithSessionInitConflictRetry<T>(
  attempt: () => Promise<T>,
  options?: {
    retryDelaysMs?: readonly number[];
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  },
): Promise<T> {
  const retryDelaysMs = options?.retryDelaysMs;
  const maxRetries = retryDelaysMs?.length ?? SESSION_INIT_CONFLICT_MAX_ATTEMPTS - 1;
  const sleep = options?.sleep ?? sleepWithAbort;
  const canRetryReportedError = (message: string) =>
    !options?.signal?.aborted &&
    isReplySessionInitConflictError(
      message.replace(/^(?:ReplySessionInitConflictError|Error): /u, ""),
    );
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    try {
      return await (attemptIndex < maxRetries
        ? runRetryableChannelAttempt(attempt, canRetryReportedError)
        : attempt());
    } catch (error) {
      if (
        !isReplySessionInitConflictError(error) ||
        attemptIndex >= maxRetries ||
        options?.signal?.aborted === true
      ) {
        throw error;
      }
      const backoffMs =
        retryDelaysMs?.[attemptIndex] ??
        computeBackoff(SESSION_INIT_CONFLICT_BACKOFF_POLICY, attemptIndex + 1);
      log.debug(
        `reply session initialization conflicted; retrying in ${backoffMs}ms (attempt ${attemptIndex + 2}/${maxRetries + 1})`,
      );
      const resumeTurn = noteChannelTurnRetry();
      let retryReady = false;
      try {
        await sleep(backoffMs, options?.signal);
        retryReady = true;
      } finally {
        resumeTurn?.(retryReady);
      }
    }
  }
}
