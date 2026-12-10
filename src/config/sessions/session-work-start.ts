import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  assertProviderReviewAcknowledgment,
  type ProviderReviewAcknowledgment,
} from "../../sessions/provider-review.js";
import {
  resolveIncognitoSessionExpiresAt,
  isIncognitoSessionKey,
} from "../../shared/incognito-session-key.js";
import { isRecoverableOrphanedTemplateInitialization } from "./template-initialization-state.js";
import type { InternalSessionEntry } from "./types.js";

type SessionWorkStartEntry = Pick<
  InternalSessionEntry,
  | "archivedAt"
  | "createdAt"
  | "incognito"
  | "initializationPending"
  | "modelSelectionLocked"
  | "sessionId"
  | "pendingProjectGitUrl"
  | "pendingWorktree"
  | "providerReview"
  | "lifecycleRevision"
> &
  Partial<Pick<InternalSessionEntry, "updatedAt">>;

type SessionWorkStartOptions = {
  /** Already-accepted results settle, and a reset replaces the lifecycle, without new model work. */
  purpose?: "accepted-result-settlement" | "lifecycle-reset";
  expectedSessionId?: string;
  /** Only workspace preparers and lifecycle cancellation may enter pending sessions. */
  allowPendingWorkspace?: true;
  providerReviewAcknowledgment?: ProviderReviewAcknowledgment;
  runId?: string;
};

/** Stable Gateway error detail for stale session lifecycle requests. */
export const SESSION_LIFECYCLE_CHANGED_ERROR_REASON = "session-changed";

type SessionWorkStartBlockReason =
  | "deleted"
  | "changed"
  | "expired"
  | "initialization_pending"
  | "provider_review"
  | "archived"
  | "workspace_pending";

export class SessionWorkStartError extends Error {
  override name = "SessionWorkStartError";

  constructor(
    readonly reason: SessionWorkStartBlockReason,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

type WorkTargetEntry = Pick<InternalSessionEntry, "sessionId"> | null | undefined;

function matchesWorkTarget(entry: WorkTargetEntry, expectedSessionId: string) {
  return entry?.sessionId === expectedSessionId;
}

/** An explicit caller target binds retries, row checks and cancellation to the same session. */
export function captureSessionWorkTarget({ expectedSessionId }: { expectedSessionId?: string }) {
  if (expectedSessionId === undefined) {
    return undefined;
  }
  return {
    requestIdentity: { expectedSessionId },
    requiredSessionId: expectedSessionId,
    matches: (entry: WorkTargetEntry) => matchesWorkTarget(entry, expectedSessionId),
  };
}

/** One work-start policy gates ordinary new work. */
export function resolveSessionWorkStartBlock(
  sessionKey: string,
  entry: SessionWorkStartEntry | null | undefined,
  options?: SessionWorkStartOptions,
): SessionWorkStartError | undefined {
  if (options?.expectedSessionId && !entry) {
    return new SessionWorkStartError(
      "deleted",
      `Session "${sessionKey}" was deleted while starting work. Retry.`,
    );
  }
  if (options?.expectedSessionId && !matchesWorkTarget(entry, options.expectedSessionId)) {
    return new SessionWorkStartError(
      "changed",
      `Session "${sessionKey}" changed while starting work. Retry.`,
    );
  }
  const incognitoExpiresAt = entry ? resolveIncognitoSessionExpiresAt(entry) : undefined;
  if (
    (entry?.incognito || isIncognitoSessionKey(sessionKey)) &&
    incognitoExpiresAt !== undefined &&
    Date.now() >= incognitoExpiresAt
  ) {
    return new SessionWorkStartError(
      "expired",
      `Incognito session "${sessionKey}" expired. Start a new Incognito session.`,
    );
  }
  if (entry?.initializationPending === true) {
    // A pending row with no continuation and no live Add owner is residue from a
    // previous process. Work proceeds and the session owner clears it; blocking
    // here would keep the conversation dead forever.
    const agentId = parseAgentSessionKey(sessionKey)?.agentId;
    if (!agentId || !isRecoverableOrphanedTemplateInitialization(entry, agentId)) {
      return new SessionWorkStartError(
        "initialization_pending",
        `Session "${sessionKey}" is still initializing. Retry after initialization completes.`,
        true,
      );
    }
  }
  if (entry?.providerReview && !options?.purpose) {
    try {
      if (!options?.providerReviewAcknowledgment) {
        return new SessionWorkStartError(
          "provider_review",
          `Session "${sessionKey}" is paused as a precaution. Review the provider findings, or reset the chat (Reset chat in the review dialog, or /reset in a chat channel).`,
        );
      }
      assertProviderReviewAcknowledgment(options.providerReviewAcknowledgment, {
        sessionKey,
        entry,
        runId: options.runId,
      });
    } catch {
      return new SessionWorkStartError(
        "provider_review",
        `Session "${sessionKey}" provider review changed. Refresh the findings before continuing.`,
      );
    }
  }
  if (entry?.archivedAt !== undefined) {
    return new SessionWorkStartError(
      "archived",
      `Session "${sessionKey}" is archived. Restore it before starting new work.`,
    );
  }
  if (
    !options?.allowPendingWorkspace &&
    (entry?.pendingProjectGitUrl !== undefined || entry?.pendingWorktree !== undefined)
  ) {
    return new SessionWorkStartError(
      "workspace_pending",
      `Session "${sessionKey}" workspace is not ready. Wait for setup to finish or retry in chat.`,
      true,
    );
  }
  return undefined;
}

export function resolveSessionWorkStartError(
  sessionKey: string,
  entry: SessionWorkStartEntry | null | undefined,
  options?: SessionWorkStartOptions,
): string | undefined {
  return resolveSessionWorkStartBlock(sessionKey, entry, options)?.message;
}
