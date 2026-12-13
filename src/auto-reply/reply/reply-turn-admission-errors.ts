import type { SessionWorkStartError } from "../../config/sessions/session-work-start.js";
import {
  SessionWorkStartChangedError,
  type SessionWorkStartChangedReason,
} from "../../config/sessions/work-start-error.js";
import type { ReplyTurnKind } from "../../sessions/session-controller.js";

export class QueuedFollowupLifecycleInvalidatedError extends Error {
  readonly reason?: SessionWorkStartChangedReason;

  constructor(
    message: string,
    options?: ErrorOptions & { reason?: SessionWorkStartChangedReason },
  ) {
    super(message, options);
    this.reason = options?.reason;
  }
}

export function rejectLifecycleInvalidatedWork(params: {
  kind: ReplyTurnKind;
  message: string;
  error?: SessionWorkStartError;
  transientSessionChange?: boolean;
  reason?: SessionWorkStartChangedReason;
}): never {
  if (params.kind === "queued_followup") {
    const error = new QueuedFollowupLifecycleInvalidatedError(params.message, {
      cause: params.error,
      reason: params.reason,
    });
    throw error;
  }
  if (params.kind === "visible" && params.transientSessionChange === true) {
    throw new SessionWorkStartChangedError(params.message, { reason: params.reason });
  }
  throw params.error ?? new Error(params.message);
}
