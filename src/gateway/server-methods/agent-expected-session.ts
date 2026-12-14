import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { matchesContinuationRequesterIncarnation } from "../../auto-reply/continuation/delegate-fold-payment.js";
import type { SessionEntry } from "../../config/sessions.js";
import {
  consumeSessionEffectHandoff,
  type SessionEffectInterrupt,
  type SessionEffectRef,
  type SessionTarget,
} from "../../sessions/session-controller.lifecycle.js";

export type ExpectedExistingSessionConstraint = {
  handoffId?: string;
  sessionId: string;
  lifecycleRevision?: string | null;
  continuationChainId?: string;
};

const EXPECTED_EXISTING_SESSION_CHANGED_REASON = "expected_existing_session_changed";

export class ExpectedExistingSessionChangedError extends Error {
  readonly details = { reason: EXPECTED_EXISTING_SESSION_CHANGED_REASON } as const;
  constructor(message: string) {
    super(message);
    this.name = "ExpectedExistingSessionChangedError";
  }
}

export function isExpectedExistingSessionChangedError(err: unknown): boolean {
  if (err instanceof ExpectedExistingSessionChangedError) {
    return true;
  }
  const details = asOptionalRecord(asOptionalRecord(err)?.details);
  return details?.reason === EXPECTED_EXISTING_SESSION_CHANGED_REASON;
}

export function resolveExpectedExistingSessionConstraint(params: {
  canUseInternalRuntimeHandoff: boolean;
  expectedExistingSessionId?: unknown;
  expectedExistingSessionLifecycleRevision?: string | null;
  expectedExistingSessionContinuationChainId?: string;
  internalRuntimeHandoffId?: unknown;
}): { ok: true; constraint?: ExpectedExistingSessionConstraint } | { ok: false; error: string } {
  const sessionId = normalizeOptionalString(params.expectedExistingSessionId);
  if (!sessionId) {
    if (params.expectedExistingSessionLifecycleRevision !== undefined) {
      return {
        ok: false,
        error: "expectedExistingSessionLifecycleRevision requires expectedExistingSessionId.",
      };
    }
    return { ok: true };
  }
  if (!params.canUseInternalRuntimeHandoff) {
    return {
      ok: false,
      error: "expectedExistingSessionId is reserved for backend callers.",
    };
  }
  const handoffId = normalizeOptionalString(params.internalRuntimeHandoffId);
  const continuationChainId = normalizeOptionalString(
    params.expectedExistingSessionContinuationChainId,
  );
  return {
    ok: true,
    constraint: {
      sessionId,
      lifecycleRevision: params.expectedExistingSessionLifecycleRevision,
      ...(continuationChainId ? { continuationChainId } : {}),
      ...(handoffId ? { handoffId } : {}),
    },
  };
}

export function validateExpectedExistingSessionTarget(params: {
  constraint?: ExpectedExistingSessionConstraint;
  requestedSessionId?: string;
  requestedSessionKey?: string;
}): string | undefined {
  if (!params.constraint) {
    return undefined;
  }
  if (!params.requestedSessionKey) {
    return "expectedExistingSessionId requires an explicit session key.";
  }
  if (params.requestedSessionId && params.requestedSessionId !== params.constraint.sessionId) {
    return "conflicting session identity constraints.";
  }
  return undefined;
}

export function assertExpectedExistingSession(params: {
  constraint?: ExpectedExistingSessionConstraint;
  entry?: SessionEntry;
  message: string;
}): void {
  if (
    params.constraint &&
    (params.entry?.sessionId !== params.constraint.sessionId ||
      (params.constraint.lifecycleRevision !== undefined &&
        (params.entry?.lifecycleRevision ?? null) !== params.constraint.lifecycleRevision) ||
      (params.constraint.continuationChainId !== undefined &&
        !matchesContinuationRequesterIncarnation(params.entry, {
          sessionId: params.constraint.sessionId,
          lifecycleRevision: params.constraint.lifecycleRevision ?? undefined,
          chainId: params.constraint.continuationChainId,
        })))
  ) {
    throw new ExpectedExistingSessionChangedError(params.message);
  }
}

export function consumeExpectedSessionWorkAdmission(params: {
  constraint?: ExpectedExistingSessionConstraint;
  target: SessionTarget;
  onInterrupt: SessionEffectInterrupt;
  isSettling?: () => boolean;
  getAbortReason?: () => unknown;
}): SessionEffectRef | undefined {
  const handoffId = params.constraint?.handoffId;
  if (!handoffId) {
    return undefined;
  }
  const lease = consumeSessionEffectHandoff({
    handoffId,
    target: params.target,
    onInterrupt: params.onInterrupt,
    isSettling: params.isSettling,
    getAbortReason: params.getAbortReason,
  });
  if (!lease) {
    throw new Error("session work admission handoff is unavailable");
  }
  return lease;
}
