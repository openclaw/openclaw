import { captureAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions.js";
import { resolveSessionWorkStartError } from "../../config/sessions/lifecycle.js";
import type { SessionWorkStartChangedReason } from "../../config/sessions/work-start-error.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  mergeSessionSnapshotChanges,
  sessionSnapshotTouchedFieldsConflict,
} from "../../config/sessions/session-snapshot-merge.js";
import {
  sessionEntryCommitGuardOptions,
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";

type PersistReplySessionEntryParams = {
  allowCreate?: boolean;
  entry: SessionEntry;
  initialEntry: SessionEntry;
  reassertLiveModelSwitchPending?: boolean;
  requireModelSelectionUnlocked?: boolean;
  sessionKey: string;
  skipMaintenance?: boolean;
  storePath: string;
  touchedFields?: ReadonlyArray<keyof SessionEntry>;
  commitGuard?: SessionSourceAssertion;
  /** Released SDK validators retain their synchronous native transaction contract. */
  nativeCommitValidation?: true;
  /** Prepared model/account checks only; session source checks travel in commitGuard. */
  validateCommit?: () => string | undefined;
};

type PersistReplySessionEntryResult =
  | { status: "current"; entry: SessionEntry }
  | { status: "model-selection-locked"; entry: SessionEntry }
  | { status: "commit-rejected"; error: string; entry: SessionEntry }
  | {
      status: "lifecycle-invalidated";
      error: string;
      reason?: SessionWorkStartChangedReason;
      entry?: SessionEntry;
    };

class SessionCommitRejectedError extends Error {}

function blockedReason(
  existingEntry: SessionEntry | undefined,
  expectedSessionId: string,
): { reason: SessionWorkStartChangedReason } | undefined {
  if (!existingEntry) {
    return { reason: "session_row_missing" };
  }
  return existingEntry.sessionId === expectedSessionId ? undefined : { reason: "session_replaced" };
}

/** Persists reply-owned state without reverting concurrent session management. */
export async function persistReplySessionEntry(
  params: PersistReplySessionEntryParams,
): Promise<PersistReplySessionEntryResult> {
  const workspaceReadiness = captureAgentWorkspaceReadiness(params.sessionKey);
  let blocked: PersistReplySessionEntryResult | undefined;
  let commitEntry = params.initialEntry;
  let persisted: SessionEntry | null;
  const commitGuard = composeSessionSourceAssertion([params.commitGuard], (assertSource) => {
    try {
      assertSource();
    } catch (error) {
      throw new SessionCommitRejectedError(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    const error = params.validateCommit?.();
    if (error) {
      throw new SessionCommitRejectedError(error);
    }
  });
  try {
    persisted = await patchSessionEntryCore(
      { sessionKey: params.sessionKey, storePath: params.storePath },
      (_entry, { existingEntry }) => {
        commitEntry = existingEntry ?? params.initialEntry;
        if (!existingEntry && params.allowCreate === true) {
          return params.entry;
        }
        const lifecycleError = resolveSessionWorkStartError(params.sessionKey, existingEntry, {
          expectedSessionId: params.initialEntry.sessionId,
          allowPendingWorkspace: workspaceReadiness ? true : undefined,
        });
        if (lifecycleError) {
          blocked = {
            status: "lifecycle-invalidated",
            error: lifecycleError,
            ...blockedReason(existingEntry, params.initialEntry.sessionId),
            ...(existingEntry ? { entry: existingEntry } : {}),
          };
          return null;
        }
        if (!existingEntry) {
          return null;
        }
        if (
          params.requireModelSelectionUnlocked === true &&
          existingEntry.modelSelectionLocked === true
        ) {
          blocked = { status: "model-selection-locked", entry: existingEntry };
          return null;
        }
        const changes = {
          initial: params.initialEntry,
          next: params.entry,
          current: existingEntry,
          touchedFields: params.touchedFields,
          reassertLiveModelSwitchPending: params.reassertLiveModelSwitchPending,
        };
        if (sessionSnapshotTouchedFieldsConflict(changes)) {
          return null;
        }
        // Reply flows persist broad snapshots. Project only reply-owned changes
        // so concurrent lifecycle, policy, and privacy updates remain authoritative.
        return mergeSessionSnapshotChanges(changes);
      },
      {
        fallbackEntry: params.entry,
        replaceEntry: true,
        skipMaintenance: params.skipMaintenance,
        ...(params.nativeCommitValidation
          ? { assertCommitAllowed: commitGuard }
          : sessionEntryCommitGuardOptions(commitGuard)),
      },
    );
  } catch (error) {
    if (error instanceof SessionCommitRejectedError) {
      return { status: "commit-rejected", error: error.message, entry: commitEntry };
    }
    throw error;
  }
  if (blocked) {
    return blocked;
  }
  if (!persisted) {
    return {
      status: "lifecycle-invalidated",
      error: `Session "${params.sessionKey}" changed while starting work. Retry.`,
      reason: "persist_rejected",
    };
  }
  return { status: "current", entry: persisted };
}
