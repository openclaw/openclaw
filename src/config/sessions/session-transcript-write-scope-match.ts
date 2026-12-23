import type { SessionTranscriptWriteScope } from "./session-accessor.types.js";
import type { InternalSessionEntry } from "./types.js";

export function transcriptWriteScopeIsCurrent(
  entry:
    | Pick<InternalSessionEntry, "sessionId" | "activeWriterRunId" | "lifecycleRevision">
    | undefined,
  sessionId: string,
  scope: SessionTranscriptWriteScope,
): boolean {
  return (
    entry !== undefined &&
    entry.sessionId === sessionId &&
    (scope.expectedOwner === undefined ||
      (entry.lifecycleRevision === scope.expectedOwner.lifecycleRevision &&
        entry.activeWriterRunId === scope.expectedOwner.activeWriterRunId)) &&
    (scope.expectedLifecycleRevision === undefined ||
      entry.lifecycleRevision === scope.expectedLifecycleRevision) &&
    (scope.expectedWriterRunId === undefined ||
      entry.activeWriterRunId === scope.expectedWriterRunId)
  );
}
