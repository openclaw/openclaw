import { isDeepStrictEqual } from "node:util";
import { getChildLogger } from "../../logging/logger.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { preserveSessionDelegationConstraints } from "./session-entry-lineage.js";
import { preserveCreationStamp } from "./session-entry-provenance.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function applySessionEntryWritePolicy(
  agentId: string,
  sessionKey: string,
  entry: SessionEntry,
  initialEntry: SessionEntry,
  canonicalPreviousEntry: SessionEntry | undefined,
  options: {
    allowStoredAliases?: boolean;
    accessMutation?: boolean;
    providerReviewMutation?: boolean;
    shellCallMutation?: boolean;
    authoringPresentationMutation?: boolean;
    profileInvolvement?: SessionEntry["profileInvolvement"];
    previousEntry?: SessionEntry | null;
    consumePendingReset?: boolean;
    preserveVisibility?: boolean;
  },
): { entry: SessionEntry; previousEntry: SessionEntry | undefined } {
  let normalizedEntry = preserveSessionDelegationConstraints(initialEntry, canonicalPreviousEntry);
  if (
    canonicalPreviousEntry?.sessionId !== normalizedEntry.sessionId ||
    canonicalPreviousEntry.lifecycleRevision !== normalizedEntry.lifecycleRevision ||
    normalizedEntry.archivedAt !== undefined ||
    normalizedEntry.incognito
  ) {
    delete normalizedEntry.resumeAfterRestart;
    delete normalizedEntry.pendingShellCalls;
    delete normalizedEntry.lifecycleRestartScope;
    delete normalizedEntry.mainRestartRecovery;
  } else {
    if (!Object.hasOwn(normalizedEntry, "resumeAfterRestart")) {
      normalizedEntry = {
        ...normalizedEntry,
        ...(canonicalPreviousEntry.resumeAfterRestart
          ? { resumeAfterRestart: canonicalPreviousEntry.resumeAfterRestart }
          : {}),
      };
    }
    if (!options.shellCallMutation) {
      const pending = canonicalPreviousEntry.pendingShellCalls;
      if (
        pending &&
        !(normalizedEntry.status === "done" && normalizedEntry.lastRunId === pending.runId)
      ) {
        normalizedEntry = { ...normalizedEntry, pendingShellCalls: pending };
      } else {
        delete normalizedEntry.pendingShellCalls;
      }
    }
    const sourceRunId = normalizedEntry.resumeAfterRestart?.sourceRunId;
    const nextRunId = normalizedEntry.lifecycleRunId;
    if (
      sourceRunId &&
      sourceRunId !== nextRunId &&
      (normalizedEntry.resumeAfterRestart?.admittedSource ||
        (nextRunId && nextRunId !== canonicalPreviousEntry.lifecycleRunId))
    ) {
      delete normalizedEntry.resumeAfterRestart;
    }
    if (
      !Object.hasOwn(normalizedEntry, "lifecycleRestartScope") &&
      canonicalPreviousEntry.lifecycleRestartScope
    ) {
      normalizedEntry = {
        ...normalizedEntry,
        lifecycleRestartScope: canonicalPreviousEntry.lifecycleRestartScope,
      };
    }
  }
  const sameSession =
    canonicalPreviousEntry?.sessionId === normalizedEntry.sessionId &&
    canonicalPreviousEntry.lifecycleRevision === normalizedEntry.lifecycleRevision;
  if (!sameSession || normalizedEntry.incognito) {
    delete normalizedEntry.skillLibraryAuthoringPresentation;
  } else if (!options.authoringPresentationMutation || normalizedEntry.archivedAt !== undefined) {
    const previous = canonicalPreviousEntry.skillLibraryAuthoringPresentation;
    if (normalizedEntry.skillLibraryAuthoringPresentation !== previous) {
      normalizedEntry = { ...normalizedEntry, skillLibraryAuthoringPresentation: previous };
    }
  }
  if (sameSession && canonicalPreviousEntry.compactionQualityDegraded) {
    normalizedEntry = { ...normalizedEntry, compactionQualityDegraded: true };
  }
  if (!options.providerReviewMutation && !options.allowStoredAliases) {
    normalizedEntry = {
      ...normalizedEntry,
      providerReview:
        canonicalPreviousEntry?.sessionId === normalizedEntry.sessionId &&
        canonicalPreviousEntry.lifecycleRevision === normalizedEntry.lifecycleRevision
          ? canonicalPreviousEntry.providerReview
          : undefined,
    };
  }
  if (normalizedEntry.providerReview?.sessionId !== normalizedEntry.sessionId) {
    delete normalizedEntry.providerReview;
  }
  if (canonicalPreviousEntry?.sandbox === "required") {
    if (
      normalizedEntry.sandbox !== "required" ||
      normalizedEntry.createdVia !== canonicalPreviousEntry.createdVia ||
      normalizedEntry.createdAt !== canonicalPreviousEntry.createdAt ||
      !isDeepStrictEqual(normalizedEntry.createdActor, canonicalPreviousEntry.createdActor)
    ) {
      getChildLogger({ subsystem: "session-sqlite" }).warn(
        "blocked role-required session creation provenance downgrade",
        { agentId, sessionKey },
      );
    }
  }
  if (!options.allowStoredAliases || canonicalPreviousEntry?.sandbox === "required") {
    normalizedEntry = preserveCreationStamp(normalizedEntry, canonicalPreviousEntry);
  }
  if (isIncognitoSessionKey(sessionKey) && normalizedEntry.createdAt === undefined) {
    normalizedEntry = {
      ...normalizedEntry,
      createdAt: canonicalPreviousEntry?.updatedAt ?? Date.now(),
    };
  }
  const involvement =
    options.profileInvolvement ??
    canonicalPreviousEntry?.profileInvolvement ??
    (entry.profileInvolvement?.key === sessionKey || options.allowStoredAliases
      ? entry.profileInvolvement
      : undefined);
  if (involvement) {
    normalizedEntry = {
      ...normalizedEntry,
      profileInvolvement: { ...involvement, key: sessionKey },
    };
  } else if (normalizedEntry.profileInvolvement) {
    const { profileInvolvement: _sourceInvolvement, ...forkEntry } = normalizedEntry;
    normalizedEntry = forkEntry;
  }
  const operatorSources = Object.hasOwn(normalizedEntry, "operatorSources")
    ? normalizedEntry.operatorSources
    : canonicalPreviousEntry?.operatorSources;
  if (operatorSources && (canonicalPreviousEntry || options.allowStoredAliases)) {
    normalizedEntry = { ...normalizedEntry, operatorSources };
  } else if (Object.hasOwn(normalizedEntry, "operatorSources")) {
    const { operatorSources: _forkSources, ...entryWithoutSources } = normalizedEntry;
    normalizedEntry = entryWithoutSources;
  }
  const previousEntry =
    options.previousEntry === undefined
      ? canonicalPreviousEntry
      : (options.previousEntry ?? undefined);
  if (
    options.consumePendingReset !== true &&
    previousEntry?.updatedAt === 0 &&
    previousEntry.sessionId === normalizedEntry.sessionId &&
    previousEntry.lifecycleRevision === normalizedEntry.lifecycleRevision
  ) {
    normalizedEntry.updatedAt = 0;
  }
  // A logical key retains confidentiality through stale bookkeeping and transcript replacement.
  // Only the canonical access mutation owner may replace its committed ACL.
  if (canonicalPreviousEntry && !options.allowStoredAliases && !options.accessMutation) {
    if (canonicalPreviousEntry.access === undefined) {
      delete normalizedEntry.access;
    } else {
      normalizedEntry.access = canonicalPreviousEntry.access;
    }
  }
  if (previousEntry && previousEntry.sessionId !== normalizedEntry.sessionId) {
    // Fresh-child installation retains its current audience; a reset must not widen Draft.
    if (options.preserveVisibility && canonicalPreviousEntry?.visibility !== undefined) {
      normalizedEntry.visibility = canonicalPreviousEntry.visibility;
    } else if (previousEntry.visibility === "draft" || normalizedEntry.visibility === "draft") {
      normalizedEntry.visibility = "draft";
    } else {
      delete normalizedEntry.visibility;
    }
  }
  return { entry: normalizedEntry, previousEntry };
}
