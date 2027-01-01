import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import { isIndexedSessionEntry } from "../../config/sessions/session-entry-codec.js";
import type { SessionTranscriptContextVersion } from "../../config/sessions/session-transcript-context-version.types.js";
import { prepareSessionTranscriptHydration } from "../../config/sessions/session-transcript-hydration.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";

/** Context reads leave this checkpoint's payload out, so it is read from its stored row. */
export async function readStoredToolCheckpoint(
  entries: readonly SessionEntry[],
  version: SessionTranscriptContextVersion | undefined,
  scope: SessionTranscriptRuntimeTarget,
  signal?: AbortSignal,
) {
  const entry = entries.findLast(
    (candidate) => candidate.type === "custom" && candidate.customType === "openclaw.system-prompt",
  );
  if (!entry || !version) {
    return undefined;
  }
  const reader = prepareSessionTranscriptHydration(scope, undefined, signal);
  const { event } = await reader.readCurrentTurnEntry({
    entryId: entry.id,
    version,
    includeEntry: true,
    allowLaterAppends: true,
  });
  reader.assertCurrent();
  return isIndexedSessionEntry(event) && event.type === "custom"
    ? { entryId: entry.id, data: event.data }
    : undefined;
}
