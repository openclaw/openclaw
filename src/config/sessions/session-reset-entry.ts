import {
  createReplySessionInitializationRevision,
  mergeConcurrentReplySessionMetadata,
} from "./session-accessor.entry-mutation.js";
import type { ReplySessionInitializationUpsertDescriptor } from "./session-reset.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function resolveReplySessionInitializationUpserts(
  descriptor: ReplySessionInitializationUpsertDescriptor,
  currentEntry: SessionEntry | undefined,
) {
  if (createReplySessionInitializationRevision(currentEntry) !== descriptor.expectedRevision) {
    return { kind: "stale" as const, currentEntry };
  }
  return {
    kind: "ready" as const,
    entry: currentEntry
      ? mergeConcurrentReplySessionMetadata({
          currentEntry,
          preparedEntry: descriptor.entry,
          snapshotEntry: descriptor.snapshotEntry,
        })
      : descriptor.entry,
    retiredEntry: descriptor.retiredEntry,
  };
}
