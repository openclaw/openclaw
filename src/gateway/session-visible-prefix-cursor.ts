import type { CurrentTranscriptProjection } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import {
  iterateVisibleMessageMetadata,
  resolveVisibleMessagePositions,
} from "../config/sessions/session-accessor.sqlite-reset-window.js";
import { readCommittedTranscriptPrefix } from "../config/sessions/session-transcript-authority.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { findOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import type { VisibleMessageCursorGuard } from "./session-transcript-read.types.js";

export function buildVisiblePrefixScopeToken(projection: CurrentTranscriptProjection): string {
  return JSON.stringify([
    findOpenClawAgentDatabaseIdentity(projection.database)?.identity,
    projection.generation,
  ]);
}

/** Moves a cursor past a committed rewrite that left every row it covers unchanged. */
export function followVisiblePrefixRewrite<T extends VisibleMessageCursorGuard>(
  cursor: T,
  sessionId: string,
  change: SessionRowChange,
): T {
  const [identity, generation]: unknown[] = JSON.parse(cursor.scopeToken);
  if (typeof identity !== "string" || typeof generation !== "string") {
    return cursor;
  }
  const prefix = readCommittedTranscriptPrefix(
    change,
    { sessionId, generation, rawSeq: cursor.indexedSeq },
    identity,
  );
  return prefix ? { ...cursor, scopeToken: JSON.stringify([identity, prefix.generation]) } : cursor;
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
