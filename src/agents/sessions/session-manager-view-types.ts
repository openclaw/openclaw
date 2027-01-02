import type { SessionTranscriptBoundedActiveContext } from "../../config/sessions/session-accessor.sqlite-contract.js";
import type { SessionEntryCohortRequest } from "../../config/sessions/session-entry-read.types.js";
import type { SessionTranscriptContextSelection } from "../../config/sessions/session-history-read.types.js";
import type { SessionTranscriptHydrationReuse } from "../../config/sessions/session-transcript-hydration.js";
import type { PreparedSessionTranscriptHydration } from "../../config/sessions/session-transcript-worker.types.js";
import type { SessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";

export const sessionManagerReadTranscriptBranch = Symbol.for(
  "openclaw.session-manager.read-transcript-branch",
);
// Only the runner replays the complete persisted suffix. A staged SDK edit
// can deliberately branch past entries missing from the loaded window.
export const sessionManagerReplayFrom = Symbol.for("openclaw.session-manager.replay-from");
export const keepPendingResults = Symbol.for("openclaw.session-manager.keep-pending-results");
export const sessionManagerReadPromptHistory = Symbol.for(
  "openclaw.session-manager.read-prompt-history",
);
export const sessionManagerSealModelContext = Symbol.for(
  "openclaw.session-manager.seal-model-context",
);
export const sessionManagerReadPersistedCompaction = Symbol.for(
  "openclaw.session-manager.read-persisted-compaction",
);
export const sessionManagerReadTranscriptEntry = Symbol.for(
  "openclaw.session-manager.read-transcript-entry",
);
export const sessionManagerReadCacheTtlTimestamp = Symbol.for(
  "openclaw.session-manager.read-cache-ttl-timestamp",
);
export const sessionManagerReadToolResultProjectionEntries = Symbol.for(
  "openclaw.session-manager.read-tool-result-projection-entries",
);

export type CacheTtlContext = { provider?: string; modelId?: string };
export type SessionManagerPersistenceTarget = SessionTranscriptTargetBinding;
export type SessionManagerBoundedContextLimits = SessionTranscriptContextSelection;
export type PreparedSessionTranscriptReload = PreparedSessionTranscriptHydration;
export type SessionManagerTranscriptCohort = {
  selection: NonNullable<SessionEntryCohortRequest["transcript"]>;
  consume: (prepared: PreparedSessionTranscriptReload, assertView: () => void) => void;
  readBeforeWriteSettlement?: boolean;
  reuse?: SessionTranscriptHydrationReuse;
};
export type SessionManagerBoundedView = Pick<
  SessionTranscriptBoundedActiveContext,
  | "activeLeafEntryId"
  | "version"
  | "opaqueParents"
  | "parents"
  | "firstKeptRanges"
  | "cacheTtlProjectionPrefixes"
  | "omittedAfterBoundary"
  | "completeActivePath"
> & { truncated?: boolean; serializedBytes?: number };
export type SessionManagerBoundedContext = SessionManagerBoundedView &
  Pick<
    SessionTranscriptBoundedActiveContext,
    "persistedSuffixStartSeq" | "boundaryCount" | "transcriptMutationAt"
  > & { limits: SessionManagerBoundedContextLimits };
