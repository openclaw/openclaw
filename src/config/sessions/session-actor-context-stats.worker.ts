import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { readCachedVisibleTranscriptStats } from "./session-accessor.sqlite-reset-window.js";
import { projectSessionActorContextMetadata } from "./session-actor-context-metadata.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";

export function initializeSessionActorContextStats(
  database: OpenClawAgentDatabase,
  state: SessionActorStoredState,
  previous?: SessionActorStoredState,
): void {
  if (
    state.transcript.contextStats ||
    !state.hot.entry ||
    state.transcript.coldArchive ||
    state.transcript.projection?.needsRebuild ||
    state.transcript.projection?.hasUnclassifiedEvents
  ) {
    return;
  }
  const version = state.hot.transcript.version;
  const prior = previous?.hot.transcript.version;
  if (
    previous?.transcript.contextStats &&
    previous.hot.entry?.sessionId === state.hot.entry.sessionId &&
    prior?.generation === version.generation &&
    prior.rawSeq === version.rawSeq &&
    prior.updatedAt === version.updatedAt
  ) {
    state.transcript.contextStats = previous.transcript.contextStats;
    return;
  }
  if (state.hot.transcript.version.rawSeq === null) {
    state.transcript.contextStats = { eventCount: 0, sizeBytes: 0, boundaryActivePosition: -1 };
    return;
  }
  const metadata = projectSessionActorContextMetadata(state);
  if (metadata) {
    state.transcript.contextStats = {
      eventCount: metadata.eventCount,
      sizeBytes: metadata.sizeBytes,
      boundaryActivePosition: -1,
    };
    return;
  }
  if (state.transcript.projection?.indexedSeq === version.rawSeq) {
    state.transcript.contextStats = readCachedVisibleTranscriptStats(
      database,
      state.hot.entry.sessionId,
      version,
    );
  }
}
