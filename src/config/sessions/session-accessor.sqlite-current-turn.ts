import { withCurrentProjectionSnapshot } from "./session-accessor.sqlite-active-projection.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import {
  readActiveTranscriptEntryAnchorFromProjection,
  readActiveTranscriptEntryIdentityInSnapshot,
} from "./session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import type { SessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type {
  SessionTranscriptCurrentTurnEntryRead,
  SessionTranscriptCurrentTurnEntryRequest,
} from "./session-transcript-worker.types.js";
import { SessionWorkStartChangedError } from "./work-start-error.js";

/** Pair one active entry with the exact hydrated view without traversing transcript history. */
export function readSessionTranscriptCurrentTurnEntry(
  scope: SessionTranscriptRuntimeTarget,
  options: SessionTranscriptCurrentTurnEntryRequest & {
    readOnly?: boolean;
    resolvedScope?: ResolvedTranscriptReadScope;
  },
): SessionTranscriptCurrentTurnEntryRead {
  return withCurrentProjectionSnapshot(
    scope,
    (projection) => {
      const { database, resolved } = projection;
      const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
      const version = projection.version;
      const unchanged = sameSessionTranscriptContextVersion(version, options.version);
      const identity =
        options.includeEntry || !unchanged
          ? readActiveTranscriptEntryIdentityInSnapshot(projection, options.entryId)
          : undefined;
      // A captured view stays valid when the only change is a later append and the entry
      // it names still occupies the same sequence. Replaced transcripts, rewrites and
      // invalidated entries keep failing.
      const appendedOnly =
        options.allowLaterAppends === true &&
        !fence &&
        options.version.generation === version.generation &&
        options.version.rawSeq !== null &&
        version.rawSeq !== null &&
        version.rawSeq > options.version.rawSeq &&
        identity !== undefined &&
        identity.seq <= options.version.rawSeq;
      if (!unchanged && !appendedOnly) {
        throw new SessionWorkStartChangedError(
          "Persisted user turn changed before replay admission. Retry the turn.",
        );
      }
      const anchor = readActiveTranscriptEntryAnchorFromProjection(projection, options.entryId);
      if (fence && anchor && anchor.rawSeq >= fence.beforeRawSeq) {
        return { kind: "current-turn-entry", version };
      }
      const event =
        options.includeEntry && identity && (!fence || identity.seq < fence.beforeRawSeq)
          ? readTranscriptEventAtSeqInTransaction(database, resolved.sessionId, identity.seq)?.event
          : undefined;
      return {
        kind: "current-turn-entry",
        version,
        anchor,
        event:
          identity &&
          isIndexedSessionEntry(event) &&
          event.id === options.entryId &&
          event.parentId === identity.parentId
            ? event
            : undefined,
      };
    },
    options,
  );
}
