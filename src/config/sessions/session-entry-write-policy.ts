import { isDeepStrictEqual } from "node:util";
import { getChildLogger } from "../../logging/logger.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { preserveSessionDelegationConstraints } from "./session-entry-lineage.js";
import { preserveCreationStamp } from "./session-entry-provenance.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

/** Apply retained logical-node policy to an already normalized entry before writing it. */
export function applySessionEntryWritePolicy(
  agentId: string,
  sessionKey: string,
  entry: SessionEntry,
  initialEntry: SessionEntry,
  canonicalPreviousEntry: SessionEntry | undefined,
  options: {
    allowStoredAliases?: boolean;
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
    // Public projections omit the shutdown marker and the run's restart resume scope;
    // same-incarnation bookkeeping retains them.
    if (!Object.hasOwn(normalizedEntry, "resumeAfterRestart")) {
      normalizedEntry = {
        ...normalizedEntry,
        ...(canonicalPreviousEntry.resumeAfterRestart
          ? { resumeAfterRestart: canonicalPreviousEntry.resumeAfterRestart }
          : {}),
      };
    }
    if (!options.shellCallMutation) {
      // Whole-row bookkeeping can carry an older list. Only the fenced shell writer
      // changes it. Normal completion retires it when the terminal run identity matches.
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
    const sourceId =
      normalizedEntry.resumeAfterRestart?.sourceRunId ??
      normalizedEntry.resumeAfterRestart?.sourceInputId;
    const nextRunId = normalizedEntry.lifecycleRunId;
    if (
      sourceId &&
      nextRunId &&
      nextRunId !== canonicalPreviousEntry.lifecycleRunId &&
      nextRunId !== sourceId
    ) {
      // Admission has transferred this row to another run. Its shutdown must not recover
      // receipts or requester authority from a predecessor whose marker clear failed.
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
  const restartRequester = Object.hasOwn(normalizedEntry, "lifecycleRestartRequester")
    ? normalizedEntry.lifecycleRestartRequester
    : sameSession && canonicalPreviousEntry.lifecycleRunId === normalizedEntry.lifecycleRunId
      ? canonicalPreviousEntry.lifecycleRestartRequester
      : undefined;
  if (
    (!canonicalPreviousEntry || sameSession) &&
    normalizedEntry.archivedAt === undefined &&
    !normalizedEntry.incognito &&
    normalizedEntry.status === undefined &&
    restartRequester !== undefined &&
    restartRequester.sessionId === normalizedEntry.sessionId &&
    restartRequester.runId === normalizedEntry.lifecycleRunId
  ) {
    normalizedEntry = { ...normalizedEntry, lifecycleRestartRequester: restartRequester };
  } else {
    // A successor must supply its own custody; stale bookkeeping cannot restore the old run.
    delete normalizedEntry.lifecycleRestartRequester;
  }
  // Archive keeps the catalog for restore. Only the admitted writer can change it.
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
    // Bookkeeping can carry a stale snapshot; only the review owner may clear its pause.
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
  // Doctor/import owners validate and select a whole creator stamp across aliases.
  // Preserve their selection unless this canonical node already owns required isolation;
  // ordinary writes cannot restamp a logical node's creator.
  if (!options.allowStoredAliases || canonicalPreviousEntry?.sandbox === "required") {
    normalizedEntry = preserveCreationStamp(normalizedEntry, canonicalPreviousEntry);
  }
  if (isIncognitoSessionKey(sessionKey) && normalizedEntry.createdAt === undefined) {
    // Pin timestamp-less creation once at the writer, never independently in
    // each Gateway observer. Existing legacy rows retain their known age.
    normalizedEntry = {
      ...normalizedEntry,
      createdAt: canonicalPreviousEntry?.updatedAt ?? Date.now(),
    };
  }
  // Personal choices follow the logical node through reset and relocation. A
  // fork has a different key; stale entry writers cannot replace committed choices.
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
  // Authenticated sources belong to this logical node's people, not its transcript generation.
  // Writers that omit the private field keep the committed sources; a fork starts without them.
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
    // Same-lifecycle bookkeeping cannot cancel the one-time reset owed by legacy state.
    normalizedEntry.updatedAt = 0;
  }
  // Fresh child installation can retain its current audience; other replacements clear it.
  if (previousEntry && previousEntry.sessionId !== normalizedEntry.sessionId) {
    if (options.preserveVisibility && canonicalPreviousEntry?.visibility !== undefined) {
      normalizedEntry.visibility = canonicalPreviousEntry.visibility;
    } else {
      delete normalizedEntry.visibility;
    }
  }
  return { entry: normalizedEntry, previousEntry };
}
