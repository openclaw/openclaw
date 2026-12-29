import type { CurrentTranscriptProjection } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import {
  iterateVisibleMessageMetadata,
  resolveVisibleMessagePositions,
} from "../config/sessions/session-accessor.sqlite-reset-window.js";
import { findOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import type { VisibleMessageCursorGuard } from "./session-transcript-read.types.js";

export function visiblePrefixScopeToken(
  identity: string | undefined,
  generation: string | undefined,
) {
  return JSON.stringify([identity, generation]);
}

export function buildVisiblePrefixScopeToken(projection: CurrentTranscriptProjection): string {
  return visiblePrefixScopeToken(
    findOpenClawAgentDatabaseIdentity(projection.database)?.identity,
    projection.generation,
  );
}

export function matchesVisiblePrefixCursor(
  projection: CurrentTranscriptProjection,
  visible: ReturnType<typeof resolveVisibleMessagePositions>,
  cursor: VisibleMessageCursorGuard,
  scopeToken = buildVisiblePrefixScopeToken(projection),
): boolean {
  if (
    scopeToken !== cursor.scopeToken ||
    projection.state.indexedSeq < cursor.indexedSeq ||
    visible.boundaryActivePosition !== cursor.boundaryActivePosition ||
    visible.postStart !== cursor.postStart ||
    visible.kept.length !== cursor.keptCount ||
    visible.total < cursor.visibleTotal
  ) {
    return false;
  }
  if (cursor.visibleTotal === 0) {
    return true;
  }
  if (cursor.lastVisibleSeq === undefined) {
    return false;
  }
  for (const row of iterateVisibleMessageMetadata(
    projection,
    cursor.visibleTotal - 1,
    cursor.visibleTotal,
  )) {
    return row.event_seq === cursor.lastVisibleSeq;
  }
  return false;
}
