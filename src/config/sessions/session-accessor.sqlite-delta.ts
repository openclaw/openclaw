import { runOwnedReadSnapshotSync } from "../../infra/database-engine/owned-read-snapshot.js";
import {
  readOpenClawAgentDatabase,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly-open.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type {
  SessionTranscriptRawDeltaLimits,
  SessionTranscriptRawDeltaResult,
  SessionTranscriptReadScope,
} from "./session-accessor.sqlite-contract.js";
import { readRawDeltaInTransaction } from "./session-accessor.sqlite-raw-delta-read.js";
import {
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
  type ResolvedTranscriptReadScope,
} from "./session-accessor.sqlite-scope.js";
import { readSessionTranscriptHotWatermark } from "./session-accessor.sqlite-transcript-watermark-read.js";
import { normalizeRawDeltaLimits } from "./session-transcript-raw-cursor.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";

export function readTranscriptRawDelta(
  scope: SessionTranscriptReadScope,
  limits: SessionTranscriptRawDeltaLimits = {},
): SessionTranscriptRawDeltaResult {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  return readRawDelta(openOpenClawAgentDatabase(toDatabaseOptions(resolved)), resolved, limits);
}

function acceptsRawDelta(result: SessionTranscriptRawDeltaResult): boolean {
  return result.kind !== "reset";
}

export function readWorkerTranscriptRawDelta(
  database: OpenClawAgentReadOnlyDatabase,
  resolved: ResolvedTranscriptReadScope,
  limits: SessionTranscriptRawDeltaLimits,
): SessionTranscriptRawDeltaResult {
  return runOwnedReadSnapshotSync<SessionTranscriptRawDeltaResult>(
    database.db,
    () => {
      const result = readOpenClawAgentDatabase(database, () =>
        readRawDelta(database, resolved, limits),
      );
      return result.found ? result.value : { kind: "missing" };
    },
    { shouldCommit: acceptsRawDelta },
  );
}

function readRawDelta(
  database: OpenClawAgentReadOnlyDatabase,
  resolved: ResolvedTranscriptReadScope,
  limits: SessionTranscriptRawDeltaLimits,
): SessionTranscriptRawDeltaResult {
  const { maxEvents, maxBytes } = normalizeRawDeltaLimits(limits);
  const readSnapshot = () => {
    const watermark = readSessionTranscriptHotWatermark(database, resolved.sessionId, {
      requireHot: true,
    });
    const beforeEventSeq = resolveSqliteSessionTranscriptReadFence({
      database,
      ...resolved,
    })?.beforeRawSeq;
    return readRawDeltaInTransaction(
      database.db,
      resolved,
      limits.cursor,
      maxEvents,
      maxBytes,
      beforeEventSeq,
      { generation: watermark.generation ?? undefined, indexedSeq: watermark.maxSeq ?? -1 },
    );
  };
  return database.db.isTransaction
    ? readSnapshot()
    : runOwnedReadSnapshotSync(database.db, readSnapshot, {
        databaseLabel: database.path,
        operationLabel: "session transcript raw delta",
        shouldCommit: acceptsRawDelta,
      });
}
